import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../translator/registerAll.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { MuseExecutor, dropMuseReasoningItems, sanitizeMuseForeignReasoning } from "../../open-sse/executors/muse.js";
import { OpenCodeExecutor } from "../../open-sse/executors/opencode.js";
import { OpenCodeGoExecutor } from "../../open-sse/executors/opencode-go.js";
import { OpenCodeZenExecutor } from "../../open-sse/executors/opencode-zen.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { proxyAwareFetch as fetch } from "../../open-sse/utils/proxyFetch.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => {
  const fetch = vi.fn();
  return { default: fetch, proxyAwareFetch: fetch };
});
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(), logError: vi.fn(),
  }),
}));
vi.mock("../../open-sse/handlers/chatCore/nonStreamingHandler.js", () => ({
  handleNonStreamingResponse: async () => ({ success: true }),
}));
vi.mock("../../open-sse/handlers/chatCore/streamingHandler.js", () => ({
  buildOnStreamComplete: () => ({}),
  handleStreamingResponse: async () => ({ success: true }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: async () => {}, saveRequestDetail: async () => {}, saveRequestUsage: async () => {},
}));

const compact = { type: "compaction", id: "cmp_fixture", encrypted_content: "opaque-fixture-content" };
const summary = "Summary: the active task is the new task.";
const ref = "resp_stored_fixture";
const compatible = "openai-compatible-responses-11111111-2222-3333-4444-555555555555";
const chat = "openai-compatible-chat-11111111-2222-3333-4444-555555555555";
const museModel = "muse-spark-1.3-contributor";
const user = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const nativeBody = (extra = {}) => ({ stream: false, input: [compact, user("Continue.")], ...extra });
const upstreamBody = (index = 0) => JSON.parse(fetch.mock.calls[index][1].body);
const upstreamResponse = (status, data) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
});

function send(provider, model, body, data = {}, options = {}) {
  return handleChatCore({
    body: structuredClone({ ...body, model }),
    modelInfo: { provider, model },
    credentials: {
      apiKey: "fixture-key", connectionId: "fixture-connection",
      providerSpecificData: { baseUrl: "https://wire.example.invalid/v1", ...data },
    },
    connectionId: "fixture-connection",
    ...options,
  });
}

beforeEach(() => {
  fetch.mockReset().mockImplementation(async () => upstreamResponse(200, { output: [] }));
});
afterEach(() => vi.restoreAllMocks());

it.each([
  ["Chat", chat, "fixture-model", { apiType: "chat" }],
  ["Claude", "anthropic-compatible-fixture", "fixture-model", {}],
  ["Gemini", "aistudio", "gemini-3.1-pro-preview", {}],
])("rejects opaque compaction before executing a %s request", async (_label, provider, model, data) => {
  const execute = vi.spyOn(getExecutor(provider), "execute");
  const result = await send(provider, model, nativeBody(), data);
  expect(result).toMatchObject({ success: false, status: 400 });
  expect(result.error).toMatch(/compaction/i);
  expect(await result.response.text()).not.toContain(compact.encrypted_content);
  expect(execute).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([false, true, undefined])("keeps native compaction and an explicit prior response with store=%s", async (store) => {
  const body = nativeBody({ previous_response_id: ref, ...(store === undefined ? {} : { store }) });
  expect((await send(compatible, "fixture-model", body, { apiType: "responses" })).success).toBe(true);
  expect(fetch.mock.calls[0][0]).toBe("https://wire.example.invalid/v1/responses");
  expect(upstreamBody().input).toEqual(body.input);
  expect(upstreamBody().previous_response_id).toBe(ref);
  expect(upstreamBody().store).toBe(store);
});

it("retains textual summaries across formats without inventing a Responses reference", async () => {
  expect((await send(chat, "fixture-model", { stream: false, input: [user(summary)] }, { apiType: "chat" })).success).toBe(true);
  expect(upstreamBody().messages).toEqual([{ role: "user", content: [{ type: "text", text: summary }] }]);
  expect((await send(compatible, "fixture-model", {
    stream: false, messages: [{ role: "user", content: summary }],
  }, { apiType: "responses" })).success).toBe(true);
  expect(upstreamBody(1).input).toEqual([user(summary)]);
  expect(upstreamBody(1)).not.toHaveProperty("previous_response_id");
});

it.each([
  ["OpenCode Free", OpenCodeExecutor, `${museModel}-free`],
  ["OpenCode Go", OpenCodeGoExecutor, museModel],
  ["OpenCode Zen", OpenCodeZenExecutor, `${museModel}-free`],
])("preserves opaque compaction and the supplied reference at the %s wire boundary", (_label, Executor, model) => {
  const body = structuredClone(nativeBody({ model, previous_response_id: ref }));
  const sent = new Executor().transformRequest(model, body, true, {});
  expect(sent.store).toBe(false);
  expect(sent.previous_response_id).toBe(ref);
  expect(sent.input[0]).toEqual(compact);
});

it("keeps the whole compaction item during Muse reasoning recovery", () => {
  const reasoning = {
    type: "reasoning", id: "rs_foreign", encrypted_content: "foreign-reasoning",
    summary: [{ type: "summary_text", text: "Readable reasoning" }],
  };
  const message = user("Continue.");
  const body = nativeBody({ input: [compact, reasoning, message] });
  const sanitized = sanitizeMuseForeignReasoning(body);
  expect(sanitized.removedHashes).toHaveLength(1);
  expect(sanitized.body.input).toEqual([compact, { type: "reasoning", summary: reasoning.summary }, message]);
  expect(dropMuseReasoningItems(body).body.input).toEqual([compact, message]);
});

it("surfaces Muse's own rejection instead of retrying an emptied compaction item", async () => {
  const error = { error: { message: "reasoning `encrypted_content` was not issued to this caller" } };
  fetch.mockResolvedValueOnce(upstreamResponse(400, error));
  const executor = new MuseExecutor();
  const result = await executor.execute({
    model: museModel, body: structuredClone(nativeBody({ previous_response_id: ref, store: false })), stream: false,
    credentials: {
      apiKey: "fixture-key",
      runtimeTransport: { baseUrl: "https://wire.example.invalid/v1/responses", format: "openai-responses" },
    },
  });
  expect(result.response.status).toBe(400);
  expect(await result.response.json()).toEqual(error);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(upstreamBody().input[0]).toEqual(compact);
  expect(upstreamBody().previous_response_id).toBe(ref);
});

const codexModel = "gpt-6.2-sol";
const codexCompact = (input = [user(summary)], extra = {}) => ({ _compact: true, stream: false, input, ...extra });
const frame = (type, payload) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
const mockCodexStream = (items, terminal = true) => new Response(
  frame("response.created", { response: { id: "resp_fixture", created_at: 1700000000 } })
  + items.map((item, index) => frame("response.output_item.done", { output_index: index, item })).join("")
  + (terminal ? frame("response.completed", { response: {
    id: "resp_fixture", status: "completed", output: items,
    usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
  } }) : ""),
  { headers: { "content-type": "text/event-stream" } },
);

it("returns a compacted JSON response without rewriting the native checkpoint", async () => {
  fetch.mockResolvedValueOnce(mockCodexStream([compact]));
  const onRequestSuccess = vi.fn();
  const result = await send("codex", codexModel, codexCompact(), {}, { onRequestSuccess });
  expect(result.success).toBe(true);
  expect(await result.response.json()).toMatchObject({
    object: "response.compaction", id: "resp_fixture", created_at: 1700000000,
    status: "completed", output: [compact], usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
  });
  expect(onRequestSuccess).toHaveBeenCalledOnce();
});

it.each([
  ["no checkpoint", [], true],
  ["duplicate checkpoints", [compact, { ...compact, id: "cmp_second" }], true],
  ["empty encrypted content", [{ ...compact, encrypted_content: "" }], true],
  ["no completion", [compact], false],
])("does not report success for Codex compact with %s", async (_label, items, terminal) => {
  fetch.mockResolvedValueOnce(mockCodexStream(items, terminal));
  const onRequestSuccess = vi.fn();
  const result = await send("codex", codexModel, codexCompact(), {}, { onRequestSuccess });
  expect(result).toMatchObject({ success: false, status: 502 });
  expect(await result.response.text()).not.toContain(compact.encrypted_content);
  expect(onRequestSuccess).not.toHaveBeenCalled();
});

it.each([
  ["previous response only", { previous_response_id: ref }],
  ["an empty array", { input: [] }],
  ["blank text", { input: " \n " }],
  ["only a trigger", { input: [{ type: "compaction_trigger" }] }],
  ["a malformed input", { input: { role: "user" } }],
  ["Chat messages", { messages: [{ role: "user", content: summary }] }],
])("rejects Codex compact with %s before dispatch", async (_label, input) => {
  const execute = vi.spyOn(getExecutor("codex"), "execute");
  const result = await send("codex", codexModel, { _compact: true, stream: false, ...input });
  expect(result).toMatchObject({ success: false, status: 400 });
  expect(result.error).toMatch(/input/i);
  expect(execute).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps the native streaming compaction event and terminal frame", async () => {
  const { handleStreamingResponse } = await vi.importActual("../../open-sse/handlers/chatCore/streamingHandler.js");
  const { createStreamController } = await import("../../open-sse/utils/streamHandler.js");
  const provider = "codex";
  const format = "openai-responses";
  const result = await handleStreamingResponse({
    providerResponse: mockCodexStream([compact]), provider, model: codexModel,
    sourceFormat: format, targetFormat: format, stream: true,
    body: codexCompact(undefined, { stream: true }), requestStartTime: Date.now(),
    connectionId: "fixture-connection", streamController: createStreamController({ provider, model: codexModel }),
  });
  const events = (await result.response.text()).split("\n")
    .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
  expect(events.find((event) => event.type === "response.output_item.done")?.item).toEqual(compact);
  expect(events.some((event) => event.type === "response.completed")).toBe(true);
});
