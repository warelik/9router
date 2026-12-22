// Production wiring for the combo account-wait contract: handleChat must hand its
// deadline/abort signal to the real combo and the combo's per-member hold must reach
// single-model account selection. Otherwise an exhausted first member falls through
// to the next model immediately, exactly as if ACCOUNT_WAIT_DEADLINE_MS were unset.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

process.env.COMBO_MODEL_WAIT_MS = "1000";

const fx = vi.hoisted(() => ({
  combos: [{ id: "c1", name: "Main", models: ["openai/model-a", "openai/model-b"] }],
}));
const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
  markAccountUnavailable: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: vi.fn(),
  extractApiKey: () => null,
  isValidApiKey: async () => false,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

const enc = new TextEncoder();
const sse = (frames) => new Response(new ReadableStream({
  start(controller) {
    for (const frame of frames) controller.enqueue(enc.encode(frame));
    controller.close();
  },
}), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const role = 'data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n';
const content = (text) => `data: {"id":"x","choices":[{"index":0,"delta":{"content":"${text}"},"finish_reason":null}]}\n\n`;
const done = "data: [DONE]\n\n";

function post(body, headers = {}, signal) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: false, cooldownMs: 0 });
  mocks.handleChatCore.mockImplementation(async ({ modelInfo }) => ({
    success: true,
    response: sse([role, content(`from-${modelInfo.model}`), done]),
  }));
});
afterEach(() => vi.useRealTimers());

describe("production combo account waiting", () => {
  it("waits for the first member's account instead of falling through to the next member", async () => {
    const unlockAt = Date.now() + 250;
    mocks.getProviderCredentials.mockImplementation(async (_provider, _exclude, model) => {
      if (model === "model-a" && Date.now() < unlockAt) {
        return {
          allRateLimited: true,
          retryAfter: new Date(unlockAt).toISOString(),
          retryAfterHuman: "reset after 1s",
          lastError: "account exhausted",
        };
      }
      return { connectionId: `conn-${model}`, connectionName: model };
    });

    const started = Date.now();
    const result = await handleChat(
      post({ model: "Main", stream: true, messages: [{ role: "user", content: "hi" }] }),
      null,
      { holdUntil: Date.now() + 900 },
    );

    expect(result.status).toBe(200);
    await expect(result.text()).resolves.toContain("from-model-a");
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(mocks.handleChatCore.mock.calls.map(([args]) => args.modelInfo.model)).toEqual(["model-a"]);
  });

  it("moves to the next member at once when the earliest unlock is beyond the member window", async () => {
    const unlockAt = Date.now() + 60_000;
    mocks.getProviderCredentials.mockImplementation(async (_provider, _exclude, model) => {
      if (model === "model-a") {
        return {
          allRateLimited: true,
          retryAfter: new Date(unlockAt).toISOString(),
          retryAfterHuman: "reset after 1m",
          lastError: "account exhausted",
          lastErrorCode: 429,
        };
      }
      return { connectionId: `conn-${model}`, connectionName: model };
    });

    const started = Date.now();
    const result = await handleChat(
      post({ model: "Main", stream: true, messages: [{ role: "user", content: "hi" }] }),
      null,
      { holdUntil: Date.now() + 900 },
    );

    expect(result.status).toBe(200);
    await expect(result.text()).resolves.toContain("from-model-b");
    expect(Date.now() - started).toBeLessThan(500);
    expect(mocks.handleChatCore.mock.calls.map(([args]) => args.modelInfo.model)).toEqual(["model-b"]);
  });

  it("retries a transiently failed account after its cooldown", async () => {
    const unlockAt = Date.now() + 250;
    const connection = { connectionId: "conn-a", connectionName: "account-a" };
    let failed = false;
    mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: true, cooldownMs: 250 });
    mocks.getProviderCredentials.mockImplementation(async () => {
      if (failed && Date.now() < unlockAt) {
        return {
          allRateLimited: true,
          retryAfter: new Date(unlockAt).toISOString(),
          retryAfterHuman: "reset after 1s",
          lastError: "overloaded",
          lastErrorCode: 503,
        };
      }
      return connection;
    });
    mocks.handleChatCore
      .mockImplementationOnce(async () => {
        failed = true;
        return {
          success: false,
          status: 503,
          error: "overloaded",
          response: new Response(JSON.stringify({ error: { message: "overloaded" } }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          }),
        };
      })
      .mockImplementation(async ({ modelInfo }) => ({
        success: true,
        response: sse([role, content(`from-${modelInfo.model}`), done]),
      }));

    const started = Date.now();
    const result = await handleChat(
      post({ model: "openai/model-a", stream: true, messages: [{ role: "user", content: "hi" }] }),
      null,
      { holdUntil: Date.now() + 900 },
    );

    expect(result.status).toBe(200);
    await expect(result.text()).resolves.toContain("from-model-a");
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
  });

  it("does not poll an account whose upstream reset is beyond the member window", async () => {
    const resetAt = Date.now() + 60_000;
    const connection = { connectionId: "conn-a", connectionName: "account-a" };
    let failed = false;
    mocks.markAccountUnavailable.mockImplementation(async (_id, _status, _error, _provider, _model, resetsAtMs) => ({
      shouldFallback: true,
      cooldownMs: resetsAtMs - Date.now(),
    }));
    mocks.getProviderCredentials.mockImplementation(async (_provider, _exclude, model) => {
      if (model === "model-a") {
        if (failed) {
          return {
            allRateLimited: true,
            retryAfter: new Date(resetAt).toISOString(),
            retryAfterHuman: "reset after 1m",
            lastError: "quota exhausted",
            lastErrorCode: 429,
          };
        }
        return connection;
      }
      return { connectionId: `conn-${model}`, connectionName: model };
    });
    mocks.handleChatCore
      .mockImplementationOnce(async () => {
        failed = true;
        return {
          success: false,
          status: 429,
          error: "quota exhausted",
          resetsAtMs: resetAt,
          response: new Response(JSON.stringify({ error: { message: "quota exhausted" } }), {
            status: 429,
            headers: { "Content-Type": "application/json" },
          }),
        };
      })
      .mockImplementation(async ({ modelInfo }) => ({
        success: true,
        response: sse([role, content(`from-${modelInfo.model}`), done]),
      }));

    const started = Date.now();
    const result = await handleChat(
      post({ model: "Main", stream: true, messages: [{ role: "user", content: "hi" }] }),
      null,
      { holdUntil: Date.now() + 900 },
    );

    expect(result.status).toBe(200);
    await expect(result.text()).resolves.toContain("from-model-b");
    expect(Date.now() - started).toBeLessThan(500);
    expect(mocks.handleChatCore.mock.calls.map(([args]) => args.modelInfo.model)).toEqual(["model-a", "model-b"]);
    expect(mocks.markAccountUnavailable).toHaveBeenCalledWith(
      "conn-a", 429, "quota exhausted", "openai", "model-a", resetAt,
    );
  });

  it("does not wait out permanent account locks", async () => {
    mocks.getProviderCredentials.mockImplementation(async () => ({
      allRateLimited: true,
      retryAfter: new Date(Date.now() + 60_000).toISOString(),
      retryAfterHuman: "reset after 1m",
      lastError: "invalid api key",
      lastErrorCode: 401,
    }));

    const started = Date.now();
    const result = await handleChat(
      post({ model: "openai/model-a", stream: true, messages: [{ role: "user", content: "hi" }] }),
      null,
      { holdUntil: Date.now() + 900 },
    );

    expect(result.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(500);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("caps account waiting with a short hint and never forwards the header", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    mocks.getProviderCredentials.mockImplementation(async (_provider, _exclude, model) => model === "model-a"
      ? { allRateLimited: true, retryAfter: new Date(now + 750).toISOString(), lastErrorCode: 429, lastError: "busy" }
      : { connectionId: "conn-b", connectionName: "account-b" });
    const response = await handleChat(post(
      { model: "Main", stream: true, messages: [{ role: "user", content: "hi" }] },
      { "X-9Router-Account-Wait-Ms": "50" },
    ));
    expect(Date.now()).toBe(now);
    await expect(response.text()).resolves.toContain("from-model-b");
    expect(mocks.handleChatCore.mock.calls[0][0].clientRawRequest.headers).not.toHaveProperty("x-9router-account-wait-ms");
  });

  it.each([0, 25])("does not extend an explicit wait of %d ms and preserves the native retry header", async holdMs => {
    vi.useFakeTimers();
    const now = Date.now();
    mocks.getProviderCredentials.mockResolvedValue({
      allRateLimited: true, retryAfter: new Date(now + 60_000).toISOString(), lastErrorCode: 429, lastError: "busy",
    });
    const response = await handleChat(post(
      { model: "Main", contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      { "x-9router-account-wait-ms": "99999999" },
    ), null, { holdUntil: holdMs ? now + holdMs : null, sourceFormatOverride: "gemini" });
    expect(Date.now()).toBe(now);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("60");
    await expect(response.json()).resolves.toMatchObject({ error: { code: response.status, status: "UNAVAILABLE" } });
    expect(mocks.getProviderCredentials).toHaveBeenCalledTimes(2);
  });

  it("does not reschedule a permanent lock while another member recovers", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    let attemptedBusy = false;
    mocks.getProviderCredentials.mockImplementation(async (_provider, _exclude, model) => {
      if (model === "model-a") {
        return { allRateLimited: true, retryAfter: new Date(now + 500).toISOString(), lastErrorCode: 401, lastError: "invalid api key" };
      }
      return { connectionId: "conn-b", connectionName: "account-b" };
    });
    mocks.handleChatCore.mockImplementation(async () => {
      if (attemptedBusy) return { success: true, response: sse([content("recovered"), done]) };
      attemptedBusy = true;
      return { success: false, status: 503, error: "busy", nativeResponse: true,
        response: Response.json({ error: { message: "busy", code: 503, status: "UNAVAILABLE" } }, {
          status: 503, headers: { "Retry-After": "1" },
        }),
      };
    });
    const pending = handleChat(post({ model: "Main", stream: true, contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      null, { holdUntil: now + 1600, sourceFormatOverride: "gemini" });
    await vi.advanceTimersByTimeAsync(1_000);
    const response = await pending;
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain("recovered");
    expect(mocks.getProviderCredentials.mock.calls.map(([, , model]) => model)).toEqual(["model-a", "model-b", "model-b"]);
  });

  it("does not poll a sole busy account before a known unlock more than 2 seconds away", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const unlock = now + 5_000;
    mocks.getProviderCredentials.mockImplementation(async () => Date.now() < unlock
      ? { allRateLimited: true, retryAfter: new Date(unlock).toISOString(), lastErrorCode: 429, lastError: "busy" }
      : { connectionId: "conn-a", connectionName: "account-a" });
    const pending = handleChat(post({ model: "openai/model-a", stream: true, messages: [{ role: "user", content: "hi" }] }),
      null, { holdUntil: now + 6_000 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(mocks.getProviderCredentials).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    await expect(response.text()).resolves.toContain("from-model-a");
    expect(mocks.getProviderCredentials).toHaveBeenCalledTimes(2);
  });

  it("preserves an out-of-window Codex 429 and Retry-After through a live budget", async () => {
    const now = Date.now();
    mocks.getProviderCredentials.mockResolvedValue({
      allRateLimited: true, retryAfter: new Date(now + 3600_000).toISOString(), lastErrorCode: 429, lastError: "route_rate_limit_exceeded",
    });
    const response = await handleChat(post({ model: "codex/gpt-5.5", messages: [{ role: "user", content: "hi" }] }),
      null, { holdUntil: now + 900 });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(3500);
    expect(mocks.getProviderCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("does not convert a combo's out-of-window Codex 429 to 502 before its deadline", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    fx.combos.push({ id: "c2", name: "CodexOnly", models: ["codex/gpt-5.5"] });
    try {
      mocks.getProviderCredentials.mockResolvedValue({
        allRateLimited: true, retryAfter: new Date(now + 60_000).toISOString(), lastErrorCode: 429, lastError: "route_rate_limit_exceeded",
      });
      const response = await handleChat(post({ model: "CodexOnly", messages: [{ role: "user", content: "hi" }] }),
        null, { holdUntil: now + 900 });
      expect(Date.now()).toBe(now);
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(mocks.getProviderCredentials).toHaveBeenCalledTimes(1);
      expect(mocks.handleChatCore).not.toHaveBeenCalled();
    } finally {
      fx.combos.pop();
    }
  });

  it.each(["while sleeping", "during selection"])("does not dispatch on Codex cancellation %s", async phase => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const now = Date.now();
    mocks.getProviderCredentials.mockImplementationOnce(async () => {
      if (phase === "during selection") {
        controller.abort("cancelled");
        return { connectionId: "conn-a" };
      }
      return { allRateLimited: true, retryAfter: new Date(now + 5000).toISOString(), lastErrorCode: 429 };
    });
    const pending = handleChat(post({ model: "codex/gpt-5.5", messages: [{ role: "user", content: "hi" }] }, {}, controller.signal),
      null, { holdUntil: now + 6000 });
    await vi.advanceTimersByTimeAsync(100);
    if (!controller.signal.aborted) controller.abort("cancelled");
    await expect(pending).resolves.toMatchObject({ status: 499 });
    expect(mocks.getProviderCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
});
