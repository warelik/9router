import { beforeEach, expect, it, vi } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { SERVER_PARTS_PREFIX } from "../../open-sse/config/defaultThinkingSignature.js";

const rows = new Map();
vi.mock("../../src/lib/db/helpers/kvStore.js", () => ({
  makeKv: () => ({
    get: async (key) => rows.get(key) ?? null,
    set: async (key, value) => { rows.set(key, value); },
    remove: async (key) => { rows.delete(key); },
    getAll: async () => Object.fromEntries(rows),
  }),
}));

let store;
const loadStore = async () => {
  vi.resetModules();
  store = await import("../../open-sse/services/thoughtSignatureStore.js");
};
beforeEach(async () => { rows.clear(); await loadStore(); });

const MODEL = "gemini-3.8-flash";
const CALL_ID = "call_fixture";
const SIG = "fixture-thought-signature";
const name = "record_version";
const args = { version: "24.21.0", metadata: { b: 2, a: 1 }, priority: ["stable", "next"] };
const sameArgs = { priority: ["stable", "next"], metadata: { a: 1, b: 2 }, version: "24.21.0" };
const changedArgs = { ...args, version: "26.11.1" };
const hostedParts = [{ toolCall: { id: "search_fixture", toolType: "GOOGLE_SEARCH_WEB", args: { queries: ["version"] } } }];

it("uses only the exact session key in memory, including when a bare entry exists", () => {
  store.storeGeminiThoughtSignature(CALL_ID, "first", "session-a", MODEL);
  store.storeGeminiThoughtSignature(CALL_ID, "second", "session-b", MODEL);
  expect(store.getGeminiThoughtSignatureSync(CALL_ID, "session-a", MODEL)).toBe("first");
  expect(store.getGeminiThoughtSignatureSync(CALL_ID, "session-b", MODEL)).toBe("second");
  expect(store.getGeminiThoughtSignatureSync(CALL_ID, "session-c", MODEL)).toBeNull();
  expect(store.getGeminiThoughtSignatureSync(CALL_ID, null, MODEL)).toBeNull();
  expect(rows.size).toBe(2);
  store.storeGeminiThoughtSignature(CALL_ID, "unscoped", null, MODEL);
  expect(store.getGeminiThoughtSignatureSync(CALL_ID, null, MODEL)).toBe("unscoped");
  expect(store.getGeminiThoughtSignatureSync(CALL_ID, "session-c", MODEL)).toBeNull();
});

it("reads only the exact scoped address from persistent storage after a cold start", async () => {
  store.storeGeminiThoughtSignature(CALL_ID, SIG, "session-a", MODEL, { name, args });
  const legacyId = "legacy-unscoped";
  rows.set(legacyId, { signature: "legacy-sig", family: "gemini", expiresAt: Date.now() + 60_000 });
  await loadStore();
  expect(await store.getGeminiThoughtSignature(CALL_ID, "session-b", MODEL)).toBeNull();
  expect(await store.getGeminiThoughtSignature(CALL_ID, null, MODEL)).toBeNull();
  expect(await store.getGeminiThoughtSignature(CALL_ID, "session-a", MODEL, { name, args: sameArgs })).toBe(SIG);
  expect(await store.getGeminiThoughtSignature(CALL_ID, "session-a", MODEL, { name, args: changedArgs })).toBeNull();
  expect(await store.getGeminiThoughtSignature(legacyId, null, MODEL)).toBe("legacy-sig");
  expect(await store.getGeminiThoughtSignature(legacyId, "session-b", MODEL)).toBeNull();
});

it("keeps distinct session and call tuples apart even with punctuation in either part", async () => {
  store.storeGeminiThoughtSignature("b:c", "first", "a", MODEL);
  store.storeGeminiThoughtSignature("c", "second", "a:b", MODEL);
  store.storeGeminiThoughtSignature("a:b:c", "unscoped", null, MODEL);
  expect(store.getGeminiThoughtSignatureSync("b:c", "a", MODEL)).toBe("first");
  expect(store.getGeminiThoughtSignatureSync("c", "a:b", MODEL)).toBe("second");
  expect(store.getGeminiThoughtSignatureSync("a:b:c", null, MODEL)).toBe("unscoped");
  await loadStore();
  expect(await store.getGeminiThoughtSignature("b:c", "a", MODEL)).toBe("first");
  expect(await store.getGeminiThoughtSignature("c", "a:b", MODEL)).toBe("second");
});

it("does not reuse ambiguous legacy addresses", async () => {
  const row = { signature: "legacy-sig", family: "gemini", expiresAt: Date.now() + 60_000 };
  rows.set("a:b:c", row);
  rows.set("a:b", row);
  expect(await store.getGeminiThoughtSignature("b:c", "a", MODEL)).toBeNull();
  expect(await store.getGeminiThoughtSignature("c", "a:b", MODEL)).toBeNull();
  expect(await store.getGeminiThoughtSignature("a:b", null, MODEL)).toBeNull();
});

it("does not return plaintext server parts as thought signatures, even for legacy rows", async () => {
  store.storeGeminiServerParts(CALL_ID, hostedParts, "session-a", MODEL, "scope-a");
  expect(store.getGeminiServerPartsSync(CALL_ID, "session-a", MODEL, "scope-a")).toEqual(hostedParts);
  const serverKey = [...rows.keys()].find((key) => key.startsWith(SERVER_PARTS_PREFIX));
  expect(serverKey).toBeDefined();
  expect(store.getGeminiThoughtSignatureSync(serverKey, null, MODEL)).toBeNull();
  const legacyKey = `${SERVER_PARTS_PREFIX}legacy`;
  rows.set(legacyKey, { signature: JSON.stringify(hostedParts), family: "gemini", expiresAt: Date.now() + 60_000 });
  await loadStore();
  expect(await store.getGeminiThoughtSignature(serverKey, null, MODEL)).toBeNull();
  expect(await store.getGeminiThoughtSignature(legacyKey, null, MODEL)).toBeNull();
});

it("compares call names and canonical arguments without inventing fingerprints for legacy callers", () => {
  store.storeGeminiThoughtSignature(CALL_ID, SIG, "session-a", MODEL, { name, args });
  const read = (call) => store.getGeminiThoughtSignatureSync(CALL_ID, "session-a", MODEL, call);
  expect(read({ name, args: sameArgs })).toBe(SIG);
  expect(read({ name: "other_tool", args })).toBeNull();
  expect(read({ name, args: changedArgs })).toBeNull();
  expect(read({ name, args: { ...args, priority: [...args.priority].reverse() } })).toBeNull();
  expect(read({ name })).toBe(SIG);
  store.storeGeminiThoughtSignature("legacy-call", "legacy-sig", "session-a", MODEL);
  expect(store.getGeminiThoughtSignatureSync("legacy-call", "session-a", MODEL, { name, args })).toBe("legacy-sig");
});

it.each(["stream", "json"])("replays server parts and signatures only for the matching anchored call (%s)", async (mode) => {
  const { openaiToGeminiRequest } = await import("../../open-sse/translator/request/openai-to-gemini.js");
  const sessionId = "session-a";
  const serverPartsSessionId = JSON.stringify(["trusted-fixture", "conversation-a"]);
  const credentials = { _clientSessionId: sessionId, _geminiServerPartsSessionId: serverPartsSessionId };
  const first = { role: "user", content: "Check the release." };
  openaiToGeminiRequest(MODEL, { messages: [first] }, false, credentials);
  const turnScope = credentials._geminiTurnScope;
  const response = {
    modelVersion: MODEL,
    candidates: [{ content: { role: "model", parts: [
      ...hostedParts,
      { thoughtSignature: SIG, functionCall: { id: CALL_ID, name, args } },
    ] } }],
  };
  if (mode === "stream") {
    const { geminiToOpenAIResponse } = await import("../../open-sse/translator/response/gemini-to-openai.js");
    geminiToOpenAIResponse(response, { turnScope, sessionId, serverPartsSessionId });
  } else {
    const { translateNonStreamingResponse } = await import("../../open-sse/handlers/chatCore/nonStreamingHandler.js");
    translateNonStreamingResponse(response, FORMATS.GEMINI, FORMATS.OPENAI, null, turnScope, sessionId, serverPartsSessionId);
  }
  const replay = (callArgs) => openaiToGeminiRequest(MODEL, { messages: [
    first,
    { role: "assistant", tool_calls: [{ id: CALL_ID, type: "function", function: { name, arguments: JSON.stringify(callArgs) } }] },
    { role: "tool", tool_call_id: CALL_ID, content: "ok" },
  ] }, false, credentials).contents.find((turn) => turn.role === "model").parts;
  const unchanged = replay(sameArgs);
  expect(unchanged.filter((part) => part.toolCall)).toEqual(hostedParts);
  expect(unchanged.find((part) => part.functionCall).thoughtSignature).toBe(SIG);
  const rewritten = replay(changedArgs);
  expect(rewritten.filter((part) => part.toolCall)).toEqual([]);
  expect(rewritten.find((part) => part.functionCall).thoughtSignature).not.toBe(SIG);
});
