import { beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
const mocks = vi.hoisted(() => ({ update: vi.fn(), latest: vi.fn(), fetch: vi.fn(), refresh: vi.fn(), shouldRefresh: vi.fn(() => true), httpsRequest: vi.fn(), markUnavailable: vi.fn(async () => ({ shouldFallback: false })) }));
vi.mock("node:https", () => ({ default: { request: mocks.httpsRequest } }));
// The OAuth fixture already contains mono 24 kHz PCM16. Only emulate the external decoder.
vi.mock("node:child_process", async (original) => ({
  ...await original(),
  spawn: vi.fn((command, args) => {
    expect(command).toBe("ffmpeg");
    const input = readFileSync(args[args.indexOf("-i") + 1]);
    expect(input.subarray(0, 4).toString()).toBe("RIFF");
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit("data", input.subarray(44));
      child.emit("close", 0);
    });
    return child;
  }),
}));
const credentials = {
  connectionId: "offline-connection", authType: "oauth", accessToken: "offline-old-token", refreshToken: "offline-refresh",
  expiresAt: "2000-01-01T00:00:00.000Z", providerSpecificData: { workspaceId: "workspace", customMetadata: "preserve-me" },
};
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: true }), getProviderConnectionById: mocks.latest, updateProviderConnection: mocks.update }));
vi.mock("@/lib/localDb.js", () => ({ getSettings: async () => ({ requireApiKey: true }), getProviderConnectionById: mocks.latest, updateProviderConnection: mocks.update }));
vi.mock("@/sse/services/auth.js", () => ({ extractApiKey: () => "offline-key", isValidApiKey: async () => true, getProviderCredentials: async () => credentials, clearAccountError: async () => {}, markAccountUnavailable: mocks.markUnavailable }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: (url, options) => options.directFetch(url, options) }));
vi.mock("@/sse/services/model.js", () => ({ getModelInfo: async () => ({ provider: "codex", model: "transcribe" }) }));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: async () => ({}), enforceKeyAccessResolved: async () => null }));
vi.mock("@/lib/network/connectionProxy.js", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("open-sse/services/oauthCredentialManager.js", () => ({ shouldRefreshCredentials: (...args) => mocks.shouldRefresh(...args), refreshProviderCredentials: mocks.refresh }));
const { POST } = await import("../../src/app/api/v1/audio/transcriptions/route.js");
function request() {
  const pcm = Buffer.alloc(44 + 4800);
  pcm.write("RIFF"); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write("WAVEfmt ", 8);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(24000, 24); pcm.writeUInt32LE(48000, 28); pcm.writeUInt16LE(2, 32);
  pcm.writeUInt16LE(16, 34); pcm.write("data", 36); pcm.writeUInt32LE(4800, 40);
  const form = new FormData(); form.set("model", "cx/transcribe"); form.set("file", new Blob([pcm], { type: "audio/wav" }), "input.wav");
  return new Request("http://localhost/v1/audio/transcriptions", { method: "POST", body: form });
}
beforeEach(() => {
  vi.clearAllMocks(); mocks.latest.mockResolvedValue(null); mocks.update.mockResolvedValue({ id: credentials.connectionId });
  mocks.shouldRefresh.mockReturnValue(true);
  mocks.refresh.mockResolvedValue({ accessToken: "offline-refreshed-token", refreshToken: "offline-rotated-refresh", expiresIn: 3600, providerSpecificData: { chatgptAccountId: "account" }, lastRefreshAt: new Date().toISOString() });
  mocks.fetch.mockImplementation(async () => Response.json({ text: "persisted" }));
  mocks.httpsRequest.mockImplementation((_url, options, callback) => {
    const req = new EventEmitter();
    req.end = (body) => {
      const response = Readable.from([Buffer.from(JSON.stringify({ text: "persisted" }))]);
      response.headers = { "content-type": "application/json" }; response.statusCode = 200; response.statusMessage = "OK";
      callback(response); req.options = options; req.body = body;
    };
    return req;
  });
});
it("uses the real persisted refresh service before sending expired-account OAuth audio", async () => {
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(mocks.httpsRequest.mock.results[0].value.body.includes(Buffer.from("RIFF"))).toBe(true);
  expect(mocks.update).toHaveBeenCalledWith("offline-connection", expect.objectContaining({ accessToken: "offline-refreshed-token", refreshToken: "offline-rotated-refresh", providerSpecificData: { workspaceId: "workspace", customMetadata: "preserve-me", chatgptAccountId: "account" } }));
  expect(mocks.httpsRequest.mock.calls[0][1].headers.Authorization).toBe("Bearer offline-refreshed-token");
  expect(mocks.httpsRequest.mock.calls[0][1].headers["ChatGPT-Account-Id"]).toBe("workspace");
  expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(mocks.httpsRequest.mock.invocationCallOrder[0]);
});
it("rejects invalid refreshed tokens before contacting transcription upstream", async () => {
  mocks.refresh.mockResolvedValue({ accessToken: "invalid\r\ncredential", expiresIn: 3600 });
  const response = await POST(request());
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain("credential");
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(mocks.httpsRequest).not.toHaveBeenCalled();
});
it("reports missing ffmpeg without sending upstream audio or marking the account unavailable", async () => {
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    queueMicrotask(() => child.emit("error", Object.assign(new Error(), { code: "ENOENT" })));
    return child;
  });
  const response = await POST(request());
  expect(response.status).toBe(503);
  expect(await response.text()).toContain("ffmpeg");
  expect(mocks.httpsRequest).not.toHaveBeenCalled();
  expect(mocks.markUnavailable).not.toHaveBeenCalled();
});
it("classifies ffmpeg SIGKILL timeout as 504 instead of 400", async () => {
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    queueMicrotask(() => child.emit("close", null, "SIGKILL"));
    return child;
  });
  const response = await POST(request());
  expect(response.status).toBe(504);
  expect(await response.text()).toContain("timed out");
  expect(mocks.httpsRequest).not.toHaveBeenCalled();
  expect(mocks.markUnavailable).not.toHaveBeenCalled();
});
it("runs reactive persisted refresh on upstream 403 just like 401", async () => {
  credentials.expiresAt = "2099-01-01T00:00:00.000Z";
  mocks.shouldRefresh.mockReturnValueOnce(false);
  let attempt = 0;
  mocks.httpsRequest.mockImplementation((_url, options, callback) => {
    attempt++;
    const req = new EventEmitter();
    req.end = (body) => {
      const statusCode = attempt === 1 ? 403 : 200;
      const response = Readable.from([Buffer.from(JSON.stringify(statusCode === 200 ? { text: "after-403-refresh" } : { error: "forbidden" }))]);
      response.headers = { "content-type": "application/json" }; response.statusCode = statusCode; response.statusMessage = statusCode === 200 ? "OK" : "Forbidden";
      callback(response); req.options = options; req.body = body;
    };
    return req;
  });
  try {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "after-403-refresh" });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.httpsRequest).toHaveBeenCalledTimes(2);
    expect(mocks.markUnavailable).not.toHaveBeenCalled();
  } finally {
    credentials.expiresAt = "2000-01-01T00:00:00.000Z";
  }
});
