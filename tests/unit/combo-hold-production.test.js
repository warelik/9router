// Production wiring for the combo account-wait contract: handleChat must hand its
// deadline/abort signal to the real combo and the combo's per-member hold must reach
// single-model account selection. Otherwise an exhausted first member falls through
// to the next model immediately, exactly as if ACCOUNT_WAIT_DEADLINE_MS were unset.
import { describe, expect, it, vi, beforeEach } from "vitest";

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

function post(body) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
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
});
