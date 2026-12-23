import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildOnStreamComplete, handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse, translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { saveUsageStats } from "../../open-sse/handlers/chatCore/requestDetail.js";
import { calculateCostFromTokens } from "../../open-sse/providers/pricing.js";
import { handleComboChat, requestScopedResponse } from "../../open-sse/services/combo.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { openaiToAntigravityResponse } from "../../open-sse/translator/response/openai-to-antigravity.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { appendRequestLog, saveRequestDetail, saveRequestUsage } from "@/lib/usageDb.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const encoder = new TextEncoder();
const event = (type, payload) => `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
const delta = text => event("response.output_text.delta", { type: "response.output_text.delta", delta: text });
const commentary = delta("Checking this. ");
const text = delta("Second chunk.");
const finished = event("response.completed", { type: "response.completed", response: { id: "r", status: "completed" } });
const done = "data: [DONE]\n\n";

async function run(userAgent, frames, { cancel = false } = {}) {
  const onRequestSuccess = vi.fn();
  const onRequestFailure = vi.fn();
  const log = { line: vi.fn(), errorLine: vi.fn() };
  const options = { targetFormat: FORMATS.OPENAI_RESPONSES, provider: "codex", model: "test", log, requestStartTime: Date.now(), body: { input: [] }, stream: true };
  const completion = buildOnStreamComplete({ ...options, onRequestFailure });
  const notice = vi.fn(completion.onStreamComplete);
  const providerResponse = new Response(new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        const middle = Math.floor(frame.length / 2);
        controller.enqueue(encoder.encode(frame.slice(0, middle)));
        controller.enqueue(encoder.encode(frame.slice(middle)));
      }
      if (!cancel) controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
  const { response } = await handleStreamingResponse({
    ...options, ...completion, userAgent, providerResponse, onRequestSuccess, onStreamComplete: notice,
    sourceFormat: FORMATS.OPENAI_RESPONSES, targetFormat: FORMATS.OPENAI_RESPONSES,
    streamController: createStreamController(options),
  });
  expect(onRequestSuccess).not.toHaveBeenCalled();
  let wire;
  if (cancel) {
    const reader = response.body.getReader();
    await reader.read();
    await reader.cancel("private cancel reason");
  } else {
    wire = await response.text();
  }
  expect(notice).toHaveBeenCalledTimes(1);
  const content = notice.mock.calls[0][0];
  expect(saveRequestDetail.mock.calls.map(([entry]) => entry.status)).toEqual([
    "pending", content.error ? "error" : content.incomplete ? "incomplete" : "success",
  ]);
  expect(saveRequestDetail.mock.calls[0][0].id).toBe(saveRequestDetail.mock.calls[1][0].id);
  expect(onRequestFailure).not.toHaveBeenCalled();
  return { wire, onRequestSuccess, content, log };
}

beforeEach(() => vi.clearAllMocks());

it.each([[FORMATS.GEMINI, 31, 95], [FORMATS.OPENAI, 28, 80]])("bills %s using the provider's output convention", (targetFormat, total, cost) => {
  saveUsageStats({ targetFormat, provider: "test", model: "test", silent: true, tokens: { prompt_tokens: 20, cached_tokens: 12, completion_tokens: 8, reasoning_tokens: 3 } });
  const { tokens } = saveRequestUsage.mock.calls[0][0];
  expect(tokens.total_tokens).toBe(total);
  expect(calculateCostFromTokens(tokens, { input: 2, cached: 1, output: 5, reasoning: 9 })).toBeCloseTo(cost / 1e6, 12);
});

describe.each([
  ["same-format translation", "test-client"],
  ["passthrough", "codex-cli"],
])("Responses terminal accounting (%s)", (_mode, userAgent) => {
  it("marks a completed stream successful once and does not concatenate accounting text twice", async () => {
    const { wire, onRequestSuccess, content } = await run(userAgent, [commentary, text, finished]);
    expect(onRequestSuccess).toHaveBeenCalledTimes(1);
    expect(content).toMatchObject({ content: "Checking this. Second chunk." });
    expect(content).not.toHaveProperty("error");
    expect(wire.match(/event: response.completed/g)).toHaveLength(1);
    expect(wire.match(/Checking this\./g)).toHaveLength(1);
    expect(wire.match(/Second chunk\./g)).toHaveLength(1);
  });

  it("charges only the non-reasoning portion at the output rate", async () => {
    const usage = { input_tokens: 20, output_tokens: 8, total_tokens: 28, input_tokens_details: { cached_tokens: 12 }, output_tokens_details: { reasoning_tokens: 3 } };
    await run(userAgent, [text, event("response.completed", { type: "response.completed", response: { id: "r", status: "completed", usage } })]);
    expect(saveRequestUsage).toHaveBeenCalledOnce();
    const { tokens } = saveRequestUsage.mock.calls[0][0];
    expect(tokens).toMatchObject({ prompt_tokens: 20, cached_tokens: 12, completion_tokens: 8, reasoning_tokens: 3, total_tokens: 28 });
    expect(calculateCostFromTokens(tokens, { input: 2, cached: 1, output: 5, reasoning: 9 })).toBeCloseTo(80 / 1e6, 12);
  });

  it.each([
    ["failed event", event("response.failed", { response: { id: "r", status: "failed", error: { message: "private upstream text" } } })],
    ["error event", event("error", { message: "private upstream text" })],
    ["failed status", event("response.done", { response: { status: "failed", error: { message: "private upstream text" } } }).trimEnd()],
    ["unframed error", 'data: {"type":"error","message":"private upstream text"}\n\n'],
  ])("does not turn a %s after commentary into success", async (_case, terminal) => {
    const { wire, onRequestSuccess, content, log } = await run(userAgent, [commentary, terminal]);
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(content).toMatchObject({ content: "Checking this. ", error: { status: 502, error: "responses_upstream_failure", requestScoped: true } });
    expect(appendRequestLog.mock.calls.map(([entry]) => entry.status)).toEqual(["502 ERROR"]);
    expect(log.line).toHaveBeenCalledWith(undefined, "✗", "FAILED 502 · responses_upstream_failure");
    expect(wire).toContain("private upstream text");
    expect(wire).not.toContain("response.completed");
  });

  it.each([
    ["response.failed", "failed", { code: "server_error" }, 500],
    ["response.failed", "failed", { code: 429 }, 429],
    ["response.completed", "completed", { type: "rate_limit_error" }, 429],
  ])("accounts for %s with status %s and error %j as HTTP %d", async (name, status, error, expected) => {
    const privateMessage = "private upstream failure text";
    const terminal = event(name, { type: name, response: {
      status, error: { ...error, message: privateMessage },
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    } });
    const { wire, onRequestSuccess, content, log } = await run(userAgent, [commentary, terminal]);
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(content.error).toEqual({ status: expected, error: "responses_upstream_failure", requestScoped: true });
    expect(appendRequestLog.mock.calls.map(([entry]) => [entry.status, entry.tokens])).toEqual([[`${expected} ERROR`, null]]);
    expect(log.line).toHaveBeenCalledWith(undefined, "✗", `FAILED ${expected} · responses_upstream_failure`);
    expect(wire).toContain(privateMessage);
    expect(saveRequestUsage).not.toHaveBeenCalled();
  });

  it.each([["EOF", ""], ["[DONE]", done]])("synthesizes exactly one failure on %s with no terminal", async (_case, ending) => {
    const { wire, onRequestSuccess, content } = await run(userAgent, [commentary, text, ending]);
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(content).toMatchObject({ content: "Checking this. Second chunk.", error: { status: 502, error: "responses_missing_terminal" } });
    expect(appendRequestLog.mock.calls.map(([entry]) => entry.status)).toEqual(["502 ERROR"]);
    expect(wire.match(/event: response.failed/g)).toHaveLength(1);
    expect(wire).toMatch(/\n\nevent: response.failed\ndata: .+\n\ndata: \[DONE\]/);
    expect(wire).not.toMatch(/event: response.completed/);
  });

  it.each(["response.incomplete", "response.done"])("preserves %s with incomplete status and real usage without reporting success or failure", async name => {
    const usage = { input_tokens: 20, output_tokens: 5, total_tokens: 25 };
    const terminal = event(name, { type: name, response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage } });
    const { wire, onRequestSuccess, content, log } = await run(userAgent, [text, terminal]);
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(content).toMatchObject({ content: "Second chunk.", incomplete: true });
    expect(content).not.toHaveProperty("error");
    expect(wire).toContain(terminal);
    expect(wire).not.toContain("response.failed");
    expect(appendRequestLog.mock.calls.map(([entry]) => entry.status)).toEqual(["200 INCOMPLETE"]);
    expect(log.line).toHaveBeenCalledWith(undefined, "📊", "INCOMPLETE");
    expect(saveRequestUsage).toHaveBeenCalledOnce();
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      tokens: expect.objectContaining({ prompt_tokens: 20, completion_tokens: 5 }),
    }));
  });

  it("records client cancellation without logging the raw reason or cooling the account", async () => {
    const { onRequestSuccess, content, log } = await run(userAgent, [commentary], { cancel: true });
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(content.error).toEqual({ status: 499, clientCancelled: true, requestScoped: true, error: "responses_missing_terminal" });
    expect(log.line).toHaveBeenCalledWith(undefined, "✗", "FAILED 499 · responses_missing_terminal");
  });
});

function nonStreamingContext(providerResponse, sourceFormat = FORMATS.OPENAI_RESPONSES, targetFormat = FORMATS.OPENAI_RESPONSES) {
  return {
    provider: targetFormat === FORMATS.OPENAI ? "openai" : "codex", model: "test", providerResponse, sourceFormat, targetFormat,
    stream: false, body: { input: [] }, requestStartTime: Date.now(),
    onRequestSuccess: vi.fn(), trackDone: vi.fn(), appendLog: vi.fn(),
    log: { line: vi.fn() },
    reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() },
  };
}
const sseResponse = text => new Response(text, { headers: { "Content-Type": "text/event-stream" } });

describe("non-streaming Responses terminal accounting", () => {
  it("returns completed Responses JSON with measured usage, not a context reserve", async () => {
    const usage = { input_tokens: 24, input_tokens_details: { cached_tokens: 12 }, output_tokens: 118, output_tokens_details: { reasoning_tokens: 104 }, total_tokens: 142 };
    const body = { id: "r", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] }], usage };
    const options = nonStreamingContext(Response.json(body));
    const result = await handleNonStreamingResponse(options);
    expect(result.success).toBe(true);
    expect((await result.response.json()).usage).toEqual(usage);
    expect(saveRequestUsage).toHaveBeenCalledOnce();
    expect(saveRequestUsage.mock.calls[0][0].tokens).toMatchObject({ prompt_tokens: 24, cached_tokens: 12, completion_tokens: 118, reasoning_tokens: 104, total_tokens: 142 });
  });

  it.each([
    ["first failure even if completed later", commentary + event("response.failed", { response: { status: "failed", error: { message: "upstream refused" } } }) + finished, "upstream refused"],
    ["bare error object", 'data: {"error":{"message":"upstream failed"}}\n\n', "upstream failed"],
    ["sentinel alone", commentary + done, "Responses stream ended without a successful terminal"],
    ["EOF alone", commentary, "Responses stream ended without a successful terminal"],
  ])("rejects %s when folding a forced SSE response", async (_label, wire, error) => {
    const options = nonStreamingContext(sseResponse(wire));
    const result = await handleForcedSSEToJson(options);
    expect(result).toMatchObject({ success: false, status: 502, error });
    expect(options.onRequestSuccess).not.toHaveBeenCalled();
    expect(options.appendLog.mock.calls).toEqual([[{ status: "FAILED 502" }]]);
    expect(saveRequestUsage).not.toHaveBeenCalled();
  });

  it.each([[{ code: "server_error" }, 500], [{ code: 429 }, 429]])("returns an explicit %j as HTTP %d without waiting for EOF", async (error, status) => {
    const message = "upstream stopped after commentary";
    const terminal = event("response.failed", { response: {
      status: "failed", error: { ...error, message }, usage: { input_tokens: 10, output_tokens: 5 },
    } });
    const cancel = vi.fn(() => new Promise(() => {}));
    const upstream = new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(commentary + terminal + finished)); },
      cancel,
    });
    const options = nonStreamingContext(new Response(upstream, { headers: { "Content-Type": "text/event-stream" } }));
    const result = await handleForcedSSEToJson(options);
    expect(result).toMatchObject({ success: false, status, error: message, requestScoped: true });
    expect(result.response.status).toBe(status);
    await expect(result.response.clone().json()).resolves.toMatchObject({ error: { message } });
    expect(options.appendLog.mock.calls).toEqual([[{ status: `FAILED ${status}` }]]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(upstream.locked).toBe(false);
    expect(options.onRequestSuccess).not.toHaveBeenCalled();
    expect(saveRequestUsage).not.toHaveBeenCalled();

    const handleSingleModel = vi.fn(async () => requestScopedResponse(result.response));
    const combo = await handleComboChat({
      body: { stream: false }, models: ["cx/test"], handleSingleModel,
      holdUntil: Date.now() + 10_000, comboStrategy: "fallback",
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    });
    expect(handleSingleModel).toHaveBeenCalledOnce();
    expect(combo).toBe(result.response);
  });

  it("keeps CRLF data-only done output, reasoning, and inclusive usage without adding cache twice", async () => {
    const reasoning = { type: "reasoning", summary: [{ type: "summary_text", text: "reasoning" }] };
    const assistant = { type: "message", role: "assistant", content: [{ type: "output_text", text: "final answer" }] };
    const usage = { input_tokens: 20, output_tokens: 8, total_tokens: 28, cached_tokens: 12,
      input_tokens_details: { cached_tokens: 12 }, output_tokens_details: { reasoning_tokens: 3 } };
    const earlyItem = { type: "response.output_item.done", output_index: 0, item: { ...assistant, content: [] } };
    const terminal = { type: "response.done", response: { id: "resp_done", status: "completed", output: [reasoning, assistant], usage } };
    const body = [earlyItem, terminal].map(item => `data: ${JSON.stringify(item)}\r\n\r\n`).join("");
    const native = nonStreamingContext(sseResponse(body));
    const result = await handleForcedSSEToJson(native);
    expect(native.onRequestSuccess).toHaveBeenCalledTimes(1);
    await expect(result.response.json()).resolves.toMatchObject({
      id: "resp_done", status: "completed", output: [reasoning, assistant], usage,
    });
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      tokens: expect.objectContaining({ prompt_tokens: 20, cached_tokens: 12, completion_tokens: 8, reasoning_tokens: 3 }),
    }));
    const chat = await handleForcedSSEToJson(nonStreamingContext(sseResponse(body), FORMATS.OPENAI));
    await expect(chat.response.json()).resolves.toMatchObject({ usage: {
      prompt_tokens: 20, completion_tokens: 8, total_tokens: 28,
      prompt_tokens_details: { cached_tokens: 12 }, completion_tokens_details: { reasoning_tokens: 3 },
    } });
  });

  it("rejects reduced JSON failures", async () => {
    for (const [body, status] of [
      [{ status: "failed" }, 502],
      [{ status: "completed", error: { code: "server_error", message: "reported failure" } }, 500],
      [{ status: "failed", error: { status: "failed", code: 429, message: "slow down" } }, 429],
    ]) {
      const options = nonStreamingContext(Response.json(body));
      expect(await handleNonStreamingResponse(options)).toMatchObject({ success: false, status, requestScoped: true });
      expect(options.appendLog.mock.calls).toEqual([[{ status: `FAILED ${status}` }]]);
      expect(options.onRequestSuccess).not.toHaveBeenCalled();
    }
    expect(saveRequestUsage).not.toHaveBeenCalled();
  });

  it.each([
    ["raw", handleNonStreamingResponse, body => Response.json(body)],
    ["forced", handleForcedSSEToJson, body => sseResponse(event("response.incomplete", { response: body }))],
  ])("delivers %s incomplete JSON with real usage but without reporting success", async (_mode, handle, makeResponse) => {
    const incomplete = {
      id: "r", object: "response", created_at: 1, status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "partial" }] }],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25, output_tokens_details: { reasoning_tokens: 2 } },
    };
    const options = nonStreamingContext(makeResponse(incomplete));
    const result = await handle(options);
    expect(result.success).toBe(true);
    expect(result.response.status).toBe(200);
    expect(options.onRequestSuccess).not.toHaveBeenCalled();
    expect(options.appendLog.mock.calls.map(([entry]) => entry.status)).toEqual(["200 INCOMPLETE"]);
    expect(saveRequestDetail.mock.calls.map(([entry]) => entry.status)).toEqual(["incomplete"]);
    expect(options.log.line).toHaveBeenCalledWith(undefined, "📊", "INCOMPLETE");
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      tokens: expect.objectContaining({ prompt_tokens: 20, completion_tokens: 5 }),
    }));
    const { tokens } = saveRequestUsage.mock.calls[0][0];
    expect(calculateCostFromTokens(tokens, { input: 2, output: 5, reasoning: 9 })).toBeCloseTo(73 / 1e6, 12);
    await expect(result.response.json()).resolves.toEqual(incomplete);
  });
});

describe("cross-format reasoning cost and non-stream converters", () => {
  async function runTranslated(targetFormat, sourceFormat, sseText) {
    const onStreamComplete = buildOnStreamComplete({
      targetFormat, provider: "test", model: "test", log: { line: vi.fn(), errorLine: vi.fn() },
      requestStartTime: Date.now(), body: {}, stream: true,
    }).onStreamComplete;
    const input = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sseText));
        controller.close();
      },
    });
    const reader = input.pipeThrough(
      createSSETransformStreamWithLogger(targetFormat, sourceFormat, "test", null, null, "test", null, {}, onStreamComplete),
    ).getReader();
    while (!(await reader.read()).done) { /* drain */ }
    await new Promise(resolve => setImmediate(resolve));
  }

  it.each([FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES])("does not double-count Gemini thoughts when translating to %s", async (sourceFormat) => {
    const chunk = {
      candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 20, cachedContentTokenCount: 12, candidatesTokenCount: 8, thoughtsTokenCount: 3, totalTokenCount: 31 },
    };
    await runTranslated(FORMATS.GEMINI, sourceFormat, `data: ${JSON.stringify(chunk)}\n\n`);
    expect(saveRequestUsage).toHaveBeenCalledOnce();
    const { tokens } = saveRequestUsage.mock.calls[0][0];
    expect(tokens).toMatchObject({ prompt_tokens: 20, cached_tokens: 12, completion_tokens: 8, reasoning_tokens: 3, total_tokens: 31 });
    expect(calculateCostFromTokens(tokens, { input: 2, cached: 1, output: 5, reasoning: 9 })).toBeCloseTo(95 / 1e6, 12);
  });

  it("retains reasoning tokens when translating Responses SSE to Claude", async () => {
    const frames = [
      event("response.output_text.delta", { type: "response.output_text.delta", delta: "ok" }),
      event("response.completed", {
        type: "response.completed",
        response: {
          id: "r", status: "completed",
          usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28, output_tokens_details: { reasoning_tokens: 3 } },
        },
      }),
    ].join("");
    await runTranslated(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, frames);
    expect(saveRequestUsage).toHaveBeenCalledOnce();
    const { tokens } = saveRequestUsage.mock.calls[0][0];
    expect(tokens).toMatchObject({ prompt_tokens: 20, completion_tokens: 8, reasoning_tokens: 3, reasoning_in_completion: true });
    expect(calculateCostFromTokens(tokens, { input: 2, output: 5, reasoning: 9 })).toBeCloseTo(92 / 1e6, 12);
  });

  it("wraps true non-stream Responses replies from Claude and Ollama as object:response", () => {
    const claudeResp = translateNonStreamingResponse(
      { id: "msg_1", model: "claude-test", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 2 } },
      FORMATS.CLAUDE, FORMATS.OPENAI_RESPONSES,
    );
    expect(claudeResp).toMatchObject({ object: "response", status: "completed", output: [{ type: "message", role: "assistant" }] });

    const ollamaResp = translateNonStreamingResponse(
      { model: "llama", message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop", prompt_eval_count: 5, eval_count: 2 },
      FORMATS.OLLAMA, FORMATS.OPENAI_RESPONSES,
    );
    expect(ollamaResp).toMatchObject({ object: "response", status: "completed", output: [{ type: "message", role: "assistant" }] });
  });

  it("preserves truncation status and usage details in forced Chat SSE to Responses JSON", async () => {
    const sse = [
      `data: ${JSON.stringify({ id: "c1", model: "gpt", choices: [{ index: 0, delta: { role: "assistant", content: "part" } }] })}\n\n`,
      `data: ${JSON.stringify({ id: "c1", model: "gpt", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 } } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const result = await handleForcedSSEToJson(nonStreamingContext(sseResponse(sse), FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI));
    await expect(result.response.json()).resolves.toMatchObject({
      object: "response",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      usage: {
        input_tokens: 20, output_tokens: 8, total_tokens: 28,
        input_tokens_details: { cached_tokens: 4 },
        output_tokens_details: { reasoning_tokens: 3 },
      },
    });
  });

  it("maps Responses incomplete reasons to OpenAI finish_reason and Gemini thoughtsTokenCount", async () => {
    const incomplete = {
      id: "r1", object: "response", created_at: 1, model: "gpt", status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "partial" }] }],
      usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28, output_tokens_details: { reasoning_tokens: 3 } },
    };
    const sse = event("response.incomplete", { response: incomplete });
    const chat = await handleForcedSSEToJson(nonStreamingContext(sseResponse(sse), FORMATS.OPENAI));
    await expect(chat.response.json()).resolves.toMatchObject({
      choices: [{ finish_reason: "length" }],
    });

    const gemini = await handleForcedSSEToJson(nonStreamingContext(sseResponse(sse), FORMATS.GEMINI));
    await expect(gemini.response.json()).resolves.toMatchObject({
      response: { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 28 } },
    });

    const ag = openaiToAntigravityResponse(
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28, completion_tokens_details: { reasoning_tokens: 3 } } },
      { _modelVersion: "m", _responseId: "id" },
    );
    expect(ag.response.usageMetadata).toEqual({
      promptTokenCount: 20, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 28,
    });
  });
});
