import { beforeEach, describe, expect, it, vi } from "vitest";
import { captureConversationId, captureSessionId } from "../../open-sse/utils/sessionManager.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { packSignature } from "../../open-sse/utils/googleAiPlanSignature.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const rows = new Map();
const { network, thinking } = vi.hoisted(() => ({ network: vi.fn(), thinking: new Map() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: network }));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => new Proxy({}, { get: (_target, name) => name === "then" ? undefined : vi.fn() }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("../../src/lib/db/repos/thinkingRepo.js", () => ({
  readThinking: (kind, id) => thinking.get(JSON.stringify([kind, id])) ?? null,
  writeThinking: changes => {
    for (const { kind, id, value } of changes) thinking.set(JSON.stringify([kind, id]), value);
  },
}));
vi.mock("../../src/lib/db/helpers/kvStore.js", () => ({
  makeKv: () => ({
    get: async (key) => rows.get(key) ?? null,
    set: async (key, value) => { rows.set(key, value); },
    remove: async (key) => { rows.delete(key); },
    getAll: async () => Object.fromEntries(rows),
  }),
}));

let store;

const MODEL = "gemini-3.8-flash";
const partsFor = (label) => [{ thoughtSignature: `sig-${label}`, toolCall: { id: "call_1", toolType: "GOOGLE_SEARCH_WEB", args: { queries: [label] } } }];

beforeEach(async () => {
  rows.clear();
  vi.resetModules();
  store = await import("../../open-sse/services/thoughtSignatureStore.js");
});

describe("server-side tool parts are bound to session and scope", () => {
  it("returns the stored parts verbatim for the same session, scope and id", () => {
    store.storeGeminiServerParts("call_1", partsFor("A"), "session-a", MODEL, "scope-1");
    expect(store.getGeminiServerPartsSync("call_1", "session-a", MODEL, "scope-1")).toEqual(partsFor("A"));
  });

  it("does not leak across sessions or scopes for the same call id", () => {
    store.storeGeminiServerParts("call_1", partsFor("A"), "session-a", MODEL, "scope-1");
    expect(store.getGeminiServerPartsSync("call_1", "session-b", MODEL, "scope-1")).toBeNull();
    expect(store.getGeminiServerPartsSync("call_1", "session-a", MODEL, "scope-2")).toBeNull();
    expect(store.getGeminiServerPartsSync("call_1", null, MODEL, "scope-1")).toBeNull();
  });

  it("keeps two scopes with the same id apart", () => {
    store.storeGeminiServerParts("call_1", partsFor("one"), "session-a", MODEL, "scope-1");
    store.storeGeminiServerParts("call_1", partsFor("two"), "session-a", MODEL, "scope-2");
    expect(store.getGeminiServerPartsSync("call_1", "session-a", MODEL, "scope-1")).toEqual(partsFor("one"));
    expect(store.getGeminiServerPartsSync("call_1", "session-a", MODEL, "scope-2")).toEqual(partsFor("two"));
  });

  it.each([
    ["missing session", [undefined, "scope-1"]],
    ["empty session", ["", "scope-1"]],
    ["numeric session", [7, "scope-1"]],
    ["missing scope", ["session-a", undefined]],
    ["empty scope", ["session-a", ""]],
    ["numeric scope", ["session-a", 7]],
  ])("neither caches nor falls back with a %s", (_label, [sessionId, scope]) => {
    store.storeGeminiServerParts("call_1", partsFor("A"), sessionId, MODEL, scope);
    expect(rows.size).toBe(0);
    store.storeGeminiServerParts("call_1", partsFor("B"), "session-a", MODEL, "scope-1");
    expect(store.getGeminiServerPartsSync("call_1", sessionId, MODEL, scope)).toBeNull();
  });

  it("cannot collide through colon delimiters", () => {
    store.storeGeminiServerParts("c:d", partsFor("first"), "a", MODEL, "b");
    store.storeGeminiServerParts("d", partsFor("second"), "a:c", MODEL, "b");
    expect(store.getGeminiServerPartsSync("c:d", "a", MODEL, "b")).toEqual(partsFor("first"));
    expect(store.getGeminiServerPartsSync("d", "a:c", MODEL, "b")).toEqual(partsFor("second"));
    expect(store.getGeminiServerPartsSync("d", "a", MODEL, "c:b")).toBeNull();
  });

  it("ignores a legacy unscoped entry written through the opaque store", () => {
    store.storeGeminiThoughtSignature("serverparts:call_1", JSON.stringify(partsFor("legacy")), "session-a", MODEL);
    store.storeGeminiThoughtSignature("serverparts:call_1", JSON.stringify(partsFor("legacy")), null, MODEL);
    expect(store.getGeminiServerPartsSync("call_1", "session-a", MODEL, "scope-1")).toBeNull();
    expect(store.getGeminiServerPartsSync("call_1", "session-b", MODEL, "scope-1")).toBeNull();
  });

  it("isolates turn-anchored parts with identical reasoning, content and scope", () => {
    const turn = { reasoning: "thinking", content: "answer", scope: "scope-1" };
    store.storeGeminiServerPartsForTurn({ ...turn, sessionId: "session-a" }, partsFor("A"), MODEL);
    expect(store.findGeminiServerPartsForTurn({ ...turn, sessionId: "session-a" }, MODEL)).toEqual(partsFor("A"));
    expect(store.findGeminiServerPartsForTurn({ ...turn, sessionId: "session-b" }, MODEL)).toBeNull();
    expect(store.findGeminiServerPartsForTurn({ ...turn, sessionId: null }, MODEL)).toBeNull();
    expect(store.findGeminiServerPartsForTurn({ ...turn, scope: "scope-2", sessionId: "session-a" }, MODEL)).toBeNull();
  });

  it("leaves the opaque thought-signature cache compatible", () => {
    store.storeGeminiThoughtSignature("call_x", "opaque-sig", "session-a", MODEL);
    expect(store.getGeminiThoughtSignatureSync("call_x", "session-a", MODEL)).toBe("opaque-sig");
    expect(store.getGeminiThoughtSignatureSync("call_x", null, MODEL)).toBeNull();
  });

  it("replays exact provider parts only for the producing model and account", async () => {
    thinking.clear();
    const prompt = { type: "message", role: "user", content: [{ type: "input_text", text: "Find the version." }] };
    const originalParts = partsFor("owner");
    const signedCall = {
      functionCall: { id: "call_1", name: "record_version", args: { version: "1" } },
      thoughtSignature: "signed-by-issuer",
    };
    const upstream = (parts, finishReason) => Response.json({
      modelVersion: MODEL, candidates: [{ content: { role: "model", parts }, finishReason }],
    });
    network.mockReset()
      .mockResolvedValueOnce(upstream([...originalParts, signedCall], "STOP"))
      .mockImplementation(async () => upstream([{ text: "ok" }], "STOP"));

    async function request({ model = MODEL, connectionId = "issuer-a", accountChanged = false, followup = true } = {}) {
      const input = [prompt];
      if (followup) input.push(
        { type: "function_call", name: "record_version", call_id: "call_1", arguments: '{"version":"1"}' },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
        { ...prompt, content: [{ type: "input_text", text: "Continue." }] },
      );
      const body = { model, stream: false, input, tools: [
        { type: "web_search" },
        { type: "function", name: "record_version", parameters: { type: "object", properties: { version: { type: "string" } } } },
      ] };
      const result = await handleChatCore({
        body, modelInfo: { provider: "gemini", model }, connectionId, accountChanged,
        credentials: { apiKey: "fixture-provider-key", connectionId },
        apiKey: "fixture-tenant-key", serverPartsTenant: "tenant",
        clientRawRequest: { endpoint: "/v1/responses", body, headers: { "x-session-id": "shared-session" } },
      });
      expect(result.success).toBe(true);
      await result.response.json();
      const sent = JSON.parse(network.mock.lastCall[1].body);
      expect(sent.tools.some(tool => tool.googleSearch)).toBe(true);
      return sent.contents.filter(turn => turn.role === "model").flatMap(turn => turn.parts);
    }

    await request({ followup: false });
    expect(await request()).toEqual([...originalParts, signedCall]);
    for (const options of [{ model: "gemini-3.7-flash" }, { connectionId: "issuer-b" }, { accountChanged: true }]) {
      const parts = await request(options);
      expect(parts.map(part => part.functionCall)).toEqual([signedCall.functionCall]);
      expect(parts[0].thoughtSignature).not.toBe(signedCall.thoughtSignature);
    }
  });

  it("checks the issuer of a packed Plan tool call before expanding it for native Gemini", async () => {
    thinking.clear();
    const prompt = { role: "user", parts: [{ text: "Read file" }] };
    const call = { id: "call_abc", name: "read_file", args: { Path: "probe.txt" } };
    const own = "b3du";
    const thought = "dGhvdWdodA==";
    const packed = packSignature([thought], own);
    const signed = { role: "model", parts: [{ functionCall: call, thoughtSignature: packed }] };
    const reply = { role: "user", parts: [{ functionResponse: { id: call.id, name: call.name, response: { result: "value" } } }] };
    const planReply = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "Content-Type": "text/event-stream" },
    });
    network.mockReset()
      .mockResolvedValueOnce(planReply([
        { event_type: "step.start", index: 0, step: { type: "thought", signature: thought } },
        { event_type: "step.stop", index: 0 },
        { event_type: "step.start", index: 1, step: { type: "function_call", id: call.id, name: call.name, arguments: call.args, signature: own } },
        { event_type: "step.stop", index: 1 },
        { event_type: "interaction.completed", interaction: { status: "requires_action" } },
      ]))
      .mockResolvedValueOnce(Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }))
      .mockImplementation(async () => planReply([
        { event_type: "step.start", index: 0, step: { type: "model_output", content: [{ type: "text", text: "ok" }] } },
        { event_type: "step.stop", index: 0 },
        { event_type: "interaction.completed", interaction: { status: "completed" } },
      ]));

    async function send(provider, connectionId, contents) {
      const model = "gemini-helium";
      const body = { model, contents, stream: false };
      const result = await handleChatCore({
        body, modelInfo: { provider, model }, connectionId, sourceFormatOverride: FORMATS.GEMINI,
        credentials: { connectionId, accessToken: "fixture", apiKey: "fixture", nativeGeminiPassthrough: true },
        apiKey: "fixture-tenant",
        clientRawRequest: { endpoint: "/v1beta/models/gemini-helium:generateContent", body, headers: { "x-session-id": "session-x" } },
      });
      expect(result.success).toBe(true);
      return { answer: await result.response.json(), sent: JSON.parse(network.mock.lastCall[1].body) };
    }

    const first = await send("google-ai-plan", "plan-a", [prompt]);
    expect(first.answer.candidates[0].content.parts[0].thoughtSignature).toBe(packed);

    const history = [prompt, signed, reply];
    const studio = await send("aistudio", "studio", history);
    expect(studio.sent.contents[1].parts).toEqual([{ functionCall: call }]);
    expect(studio.sent.contents[2]).toEqual(reply);
    const second = await send("google-ai-plan", "plan-b", history);
    expect(second.sent.input.some(step => step.signature === thought || step.signature === own)).toBe(false);
    const back = await send("google-ai-plan", "plan-a", history);
    expect(back.sent.input.filter(step => step.signature).map(step => step.signature)).toEqual([thought, own]);
    expect(signed.parts[0].thoughtSignature).toBe(packed);
  });
});

describe("captureConversationId", () => {
  const capture = (rawHeaders, body = {}) => captureConversationId(body, { rawHeaders });

  it.each([
    ["no headers or body", {}, {}],
    ["a plain metadata.user_id", {}, { metadata: { user_id: "user-123" } }],
    ["a shared prompt_cache_key", {}, { prompt_cache_key: "shared-cache-key" }],
    ["a client request id", { "x-client-request-id": "req-1" }, {}],
    ["a workspace or account value", { "x-workspace-id": "ws-1", "x-account-id": "acct-1" }, { workspace_id: "ws-1" }],
  ])("is never genuine for %s", (_label, headers, body) => {
    expect(capture(headers, body)).toBeNull();
  });

  it("takes declared body and header identities", () => {
    expect(capture({}, { session_id: "body-session" })).toBe("body-session");
    expect(capture({}, { conversation_id: "conv-1", session_id: "body-session" })).toBe("conv-1");
    expect(capture({ "session-id": "session-1" })).toBe("session-1");
    expect(capture({ "x-session-id": "x-1", "session-id": "session-1" })).toBe("x-1");
    expect(capture({ "x-amp-thread-id": "amp-1" })).toBe("amp-1");
  });

  it("prefers the Codex thread-id over the session-id and is stable across calls", () => {
    const headers = { "session-id": "session-1", "thread-id": "thread-1" };
    expect(capture(headers)).toBe("thread-1");
    expect(capture(headers, { prompt_cache_key: "ignored" })).toBe("thread-1");
    expect(capture({ "thread-id": "thread-1" })).toBe("thread-1");
  });

  it("recognizes Claude Code sessions", () => {
    expect(capture({}, { metadata: { user_id: "user_abc_account__session_0123abcd-ef01" } })).toBe("claude:0123abcd-ef01");
    expect(capture({ "x-claude-code-session-id": "cc-1" })).toBe("claude:cc-1");
  });

  it("does not change the provider transport session", () => {
    const transport = captureSessionId({}, { rawHeaders: {} }, "selected-provider-credential");
    expect(typeof transport).toBe("string");
    expect(transport.length).toBeGreaterThan(0);
    expect(capture({})).toBeNull();
    expect(captureSessionId({}, { rawHeaders: {} }, "selected-provider-credential")).toBe(transport);
  });
});
