import { afterEach, describe, expect, it, vi } from "vitest";
import { geminiToInteractionsBody, GoogleAiPlanExecutor, InteractionsToGemini } from "../../open-sse/executors/google-ai-plan.js";
import { packSignature, unwrapGoogleAiPlanSignaturesForNativeGemini } from "../../open-sse/utils/googleAiPlanSignature.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("@/lib/usageDb.js", () => ({ appendRequestLog: vi.fn(async () => {}) }));

const start = (index, step) => ({ event_type: "step.start", index, step });
const stop = index => ({ event_type: "step.stop", index });
const delta = (index, delta) => ({ event_type: "step.delta", index, delta });
const complete = (status = "completed", usage) => ({ event_type: "interaction.completed", interaction: { status, usage } });
const model = parts => ({ role: "model", parts });
const call = (name, id) => ({ functionCall: { name, ...(id && { id }) } });
const result = (name, response, id) => ({ functionResponse: { name, response, ...(id && { id }) } });
const convert = (...contents) => geminiToInteractionsBody("gemini-test", { contents }).input;
const partsOf = chunk => chunk.candidates[0].content.parts;
const frame = event => `data: ${JSON.stringify(event)}\n\n`;
const upstream = body => new Response(body, { headers: { "Content-Type": "text/event-stream" } });
const run = async (options = {}) => (await new GoogleAiPlanExecutor().execute({ model: "gemini-test", body: {}, stream: true, ...options })).response;
const execute = async (events, stream = true) => {
  const response = upstream(events.map(frame).join(""));
  proxyAwareFetch.mockResolvedValueOnce(response);
  return run({ stream });
};

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("Google AI Plan native Gemini bridge", () => {
  it("converts only safe int64 constraints at schema positions", () => {
    const schema = {
      type: "OBJECT", description: "01", default: { maxItems: "5" }, enum: [{ minItems: "3" }],
      properties: {
        maxItems: { type: "ARRAY", maxItems: "2", minItems: "0", items: [{ type: "STRING", minLength: "1", maxLength: "03" }] },
        ImagePaths: { type: "ARRAY", maxItems: "9007199254740992", contains: { maxItems: "4" }, prefixItems: [{ minItems: "9" }] },
      },
      $defs: { maxItems: { minProperties: "1" } },
      definitions: { nested: { maxProperties: "2" } },
      patternProperties: { "^x": { anyOf: [{ oneOf: [{ allOf: [{ not: { additionalProperties: { maxLength: "3" } } }] }] }] } },
    };
    const before = structuredClone(schema);
    const tools = [{ functionDeclarations: [{ name: "001", parameters: schema }, { name: "other", parametersJsonSchema: { maxItems: "1" } }] }];
    const [first, second] = geminiToInteractionsBody("gemini-test", { tools }).tools;
    expect(first).toMatchObject({
      name: "001", parameters: {
        type: "OBJECT", description: "01", default: { maxItems: "5" }, enum: [{ minItems: "3" }],
        properties: {
          maxItems: { type: "ARRAY", maxItems: 2, minItems: 0, items: [{ type: "STRING", minLength: 1, maxLength: 3 }] },
          ImagePaths: { maxItems: "9007199254740992", contains: { maxItems: 4 }, prefixItems: [{ minItems: 9 }] },
        },
        $defs: { maxItems: { minProperties: 1 } }, definitions: { nested: { maxProperties: 2 } },
        patternProperties: { "^x": { anyOf: [{ oneOf: [{ allOf: [{ not: { additionalProperties: { maxLength: 3 } } }] }] }] } },
      },
    });
    expect(second.parameters).toEqual({ maxItems: 1 });
    expect(schema).toEqual(before);
  });

  it("round-trips signed thoughts and call IDs, and unwraps only packed model calls for other providers", () => {
    const folder = new InteractionsToGemini("gemini-test");
    const sigA = "YWJj", sigB = "ZGVm", own = "Z2hp", raw = "amts";
    const output = [
      start(0, { type: "thought", signature: sigA }), stop(0),
      start(1, { type: "thought", signature: sigB }), stop(1),
      start(2, { type: "function_call", id: "call_1", name: "read" }),
      delta(2, { type: "thought_signature", signature: own }),
      delta(2, { type: "arguments_delta", arguments: '{"path":"abc"}' }), stop(2),
      complete("requires_action", { total_input_tokens: 7, total_cached_tokens: 3, total_output_tokens: 5, total_thought_tokens: 2, total_tokens: 12 }),
    ].flatMap(event => folder.push(event));
    const first = partsOf(output[0])[0];
    expect(atob(first.thoughtSignature)).toBe(`gaip1:${sigA},${sigB}:${own}`);
    expect(output.at(-1)).toMatchObject({ candidates: [{ finishReason: "STOP" }], usageMetadata: {
      promptTokenCount: 7, cachedContentTokenCount: 3, candidatesTokenCount: 5, thoughtsTokenCount: 2, totalTokenCount: 12,
    } });
    const recent = model([first, call("read"), call("read", "call_2"), { ...call("read", "other"), thoughtSignature: raw }]);
    const payload = { value: { keep: true } };
    const steps = convert(recent, { role: "user", parts: [
      result("read", "explicit second", "call_2"),
      result("read", payload),
      result("read", "synthetic next"),
      result("read", "last", "other"),
    ] });
    expect(steps.map(step => step.signature).slice(0, 3)).toEqual([sigA, sigB, own]);
    expect(steps.filter(step => step.type === "function_call").map(step => step.id)).toEqual(["call_1", "call_3", "call_2", "other"]);
    expect(steps.filter(step => step.type === "function_result").map(step => [step.call_id, step.result])).toEqual([
      ["call_2", "explicit second"], ["call_1", JSON.stringify(payload)], ["call_3", "synthetic next"], ["other", "last"],
    ]);
    const old = { ...call("old"), thought_signature: `gaip1:${sigA},${sigB}:` };
    const contents = [model([first, old, recent.parts[3]]), { role: "user", parts: [old] }];
    const native = unwrapGoogleAiPlanSignaturesForNativeGemini({ contents });
    expect(native.contents[0].parts.map(part => part.thoughtSignature)).toEqual([sigA, sigB, own, sigA, sigB, raw]);
    expect(native.contents[1]).toBe(contents[1]);
    expect(native.contents[0].parts.at(-1)).toBe(recent.parts[3]);
    expect(contents[0].parts[0]).toBe(first);
    expect(convert(model([old])).map(step => step.signature)).toEqual([sigA, sigB, undefined]);
  });

  it("pairs identified results with anonymous calls without reusing the result ID or mutating history", () => {
    const calls = [call("read"), call("read", "keep"), call("read")];
    const results = [result("read", "first", "external"), result("read", "second", "keep"), result("read", "third")];
    const steps = convert(model(calls), { role: "user", parts: results });
    const callIds = steps.filter(step => step.type === "function_call").map(step => step.id);
    expect(callIds.slice(0, 2)).toEqual(["external", "keep"]);
    expect(callIds[2]).toMatch(/^call_\d+$/);
    expect(new Set(callIds).size).toBe(3);
    expect(steps.filter(step => step.type === "function_result").map(step => step.call_id)).toEqual(callIds);
    expect(calls[0].functionCall).not.toHaveProperty("id");
    expect(calls[2].functionCall).not.toHaveProperty("id");
  });

  it("replays signed summary and signed nonempty text once each without losing model output", () => {
    const steps = convert(model([
      { thought: true, text: "summary", thoughtSignature: "YWJj" },
      { text: "answer", thoughtSignature: "ZGVm" },
      { ...call("read"), thoughtSignature: "gaip1:YWJj,ZGVm:amts" },
    ]));
    expect(steps).toMatchObject([
      { type: "thought", signature: "YWJj", summary: [{ type: "text", text: "summary" }] },
      { type: "thought", signature: "ZGVm" },
      { type: "model_output", content: [{ type: "text", text: "answer" }] },
      { type: "function_call", name: "read", signature: "amts" },
    ]);
  });

  it("keeps a zero-argument call without inventing a response signature", async () => {
    const response = await execute([
      start(0, { type: "function_call", name: "read", arguments: {} }), stop(0), complete("requires_action"),
    ], false);
    expect(response.status).toBe(200);
    expect(partsOf(await response.json())).toEqual([{ functionCall: { name: "read", args: {} } }]);
  });

  it.each(["{", "[]", "null"])("rejects invalid arguments %s before output", async args => {
    const response = await execute([
      start(0, { type: "function_call", name: "read" }), delta(0, { type: "arguments_delta", arguments: args }), stop(0), complete(),
    ]);
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: { code: 502, message: "Invalid Google AI plan function call" } });
  });

  it("does not emit a nameless call, or close an open tool call on error or failed completion", () => {
    const names = new InteractionsToGemini("gemini-test");
    names.push(start(0, { type: "function_call" }));
    expect(names.push(stop(0))).toEqual([]);
    expect(names.error).toMatchObject({ code: 502 });
    for (const terminal of [complete("failed"), { event_type: "error", error: { code: 503, message: "busy" } }]) {
      const folder = new InteractionsToGemini("gemini-test");
      folder.push(start(0, { type: "function_call", name: "read", arguments: {} }));
      expect(folder.push(terminal)).toEqual([]);
      expect(folder.toJson().candidates[0]).not.toHaveProperty("finishReason");
      expect(partsOf(folder.toJson())).toEqual([]);
    }
  });

  it("reports an unfinished head as HTTP 502 and preserves an early provider status", async () => {
    const unfinished = await execute([start(0, { type: "function_call", name: "read" })]);
    expect(unfinished.status).toBe(502);
    expect((await unfinished.json()).error.message).toContain("ended before");
    const providerError = await execute([{ event_type: "error", error: { code: 429, message: "busy" } }]);
    expect(providerError.status).toBe(429);
    await expect(providerError.json()).resolves.toEqual({ error: { code: 429, message: "busy" } });
  });

  it.each([[429, 429], ["INVALID_ARGUMENT", 400]])("preserves a late provider failure %s after text without STOP", async (code, status) => {
    const response = await execute([
      start(0, { type: "model_output", content: [{ type: "text", text: "partial" }] }),
      { event_type: "error", error: { code, message: "original provider message" } },
      complete(),
    ]);
    expect(response.status).toBe(200);
    const chunks = (await response.text()).split("\n").filter(line => line.startsWith("data: "))
      .map(line => JSON.parse(line.slice(6)));
    expect(chunks).toHaveLength(2);
    expect(partsOf(chunks[0])).toEqual([{ text: "partial" }]);
    expect(chunks[1]).toEqual({ error: { code: status, message: "original provider message" } });
    expect(chunks.some(chunk => chunk.candidates?.[0].finishReason)).toBe(false);
  });

  it.each(["{broken", "data: [DONE]\n\n", '{"type":"not-an-interaction-event"}'])("rejects malformed records before a later completion: %s", async bad => {
    proxyAwareFetch.mockResolvedValueOnce(upstream((bad.startsWith("data:") ? bad : `data: ${bad}\n\n`) + frame(complete())));
    const response = await run();
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: { code: 502, message: "Invalid Google AI plan stream event" } });
  });

  it("returns one error after text when malformed data precedes completion", async () => {
    const text = start(0, { type: "model_output", content: [{ type: "text", text: "partial" }] });
    proxyAwareFetch.mockResolvedValueOnce(upstream(frame(text) + "data: broken\n\n" + frame(complete())));
    const response = await run();
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw.match(/"error":/g)).toHaveLength(1);
    expect(raw).toContain('"text":"partial"');
    expect(raw).toContain('"code":502,"message":"Invalid Google AI plan stream event"');
    expect(raw).not.toContain("STOP");
  });

  it("joins data fields across split CRLF records and cancels an open unary stream after completion", async () => {
    const cancel = vi.fn(() => new Promise(() => {}));
    const encoder = new TextEncoder();
    const source = new ReadableStream({
      start(controller) {
        for (const chunk of [
          ': keepalive\r\n\r\ndata: \r\n\r\ndata: {"event_type":"step.start","index":0,\r',
          '\n: comment between fields\r\ndata: "step":{"type":"model_output","content":[{"type":"text","text":"hello"}]}}\r\n\r',
          '\n' + frame(complete()),
        ]) controller.enqueue(encoder.encode(chunk));
      },
      cancel,
    });
    proxyAwareFetch.mockResolvedValueOnce(upstream(source));
    const response = await run({ stream: false });
    expect(response.status).toBe(200);
    expect(partsOf(await response.json())).toEqual([{ text: "hello" }]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(source.locked).toBe(false);
  });

  it("accepts a final record without a blank separator and an error envelope without event_type", async () => {
    proxyAwareFetch.mockResolvedValueOnce(upstream(frame(complete()).trimEnd()));
    expect((await run({ stream: false })).status).toBe(200);
    proxyAwareFetch.mockResolvedValueOnce(upstream('data: {"error":{"code":429,"message":"busy"}}\n\n'));
    const response = await run();
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: { code: 429, message: "busy" } });
  });

  it("retries only the provisioning 403 on its 2 second backoff", async () => {
    vi.useFakeTimers();
    proxyAwareFetch
      .mockResolvedValueOnce(Response.json({ error: { message: "Propagation of the new permission may take a few minutes" } }, { status: 403 }))
      .mockResolvedValueOnce(upstream(frame(complete())));
    const result = run({ stream: false });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(proxyAwareFetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).status).toBe(200);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [403, "Permission denied", null],
    [403, "Propagation of the new permission may take a few minutes", "30"],
    [503, "Busy", "30"],
  ])("does not retry HTTP %d with %s and Retry-After %s", async (status, message, retryAfter) => {
    vi.useFakeTimers();
    const response = Response.json({ error: { message } }, { status, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
    proxyAwareFetch.mockResolvedValueOnce(response);
    const pending = run({ stream: false });
    await vi.runAllTimersAsync();
    expect(await pending).toBe(response);
    expect(response.headers.get("Retry-After")).toBe(retryAfter);
    expect(proxyAwareFetch).toHaveBeenCalledOnce();
  });

  it.each(["plan-access-token", undefined])("only sends the plan bearer from credentials, if present (%s)", async accessToken => {
    proxyAwareFetch.mockResolvedValueOnce(upstream(frame(complete())));
    const response = await run({
      stream: false,
      credentials: { accessToken, apiKey: "fixture-key" },
      providerOverrides: { headers: {
        aUtHoRiZaTiOn: "Bearer override", DPoP: "fixture-proof", "X-Goog-User-Project": "fixture-project",
        "x-GoOg-Api-Key": "override-key", "X-9router-Account-Wait-MS": "5000", "X-Request-Id": "fixture",
      } },
    });
    expect(response.status).toBe(200);
    const actual = new Headers(proxyAwareFetch.mock.calls[0][1].headers);
    expect(actual.get("authorization")).toBe(accessToken ? `Bearer ${accessToken}` : null);
    for (const name of ["dpop", "x-goog-user-project", "x-goog-api-key", "x-9router-account-wait-ms"]) {
      expect(actual.has(name)).toBe(false);
    }
    expect(actual.get("x-request-id")).toBe("fixture");
  });

  it("keeps pulling past silent events after the head buffer deadline elapses", async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    let push;
    const source = new ReadableStream({
      start(controller) {
        push = event => controller.enqueue(encoder.encode(frame(event)));
      },
    });
    proxyAwareFetch.mockResolvedValueOnce(upstream(source));
    const pending = run();
    await vi.advanceTimersByTimeAsync(15_000);
    const response = await pending;
    vi.useRealTimers();
    expect(response.status).toBe(200);

    const reading = response.text();
    for (const event of [
      { event_type: "interaction.created" },
      { event_type: "interaction.status_update" },
      start(0, { type: "thought" }),
      delta(0, { type: "thought_signature", signature: "dGhvdWdodA==" }),
      stop(0),
      start(1, { type: "function_call", id: "call_1", name: "read_file", arguments: {} }),
      delta(1, { type: "arguments_delta", arguments: '{"Path":"a.txt"}' }),
      stop(1),
      complete("requires_action", { total_input_tokens: 10, total_output_tokens: 5, total_tokens: 15 }),
    ]) push(event);

    const raw = await reading;
    const chunks = raw.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    expect(chunks).toHaveLength(2);
    expect(partsOf(chunks[0])).toEqual([{
      functionCall: { id: "call_1", name: "read_file", args: { Path: "a.txt" } },
      thoughtSignature: packSignature(["dGhvdWdodA=="]),
    }]);
    expect(chunks[1].candidates[0].finishReason).toBe("STOP");
    expect(chunks[1].usageMetadata).toMatchObject({ promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 });
  });

  it("keeps pulling past silent events after an initial chunk landed in the head buffer", async () => {
    const encoder = new TextEncoder();
    let push;
    const source = new ReadableStream({
      start(controller) {
        push = event => controller.enqueue(encoder.encode(frame(event)));
        push(start(0, { type: "thought", summary: [{ text: "thinking" }] }));
      },
    });
    proxyAwareFetch.mockResolvedValueOnce(upstream(source));
    const response = await run();
    expect(response.status).toBe(200);

    const reading = response.text();
    for (const event of [
      stop(0),
      start(1, { type: "function_call", id: "call_2", name: "read_file", arguments: {} }),
      delta(1, { type: "arguments_delta", arguments: '{"Path":"b.txt"}' }),
      { event_type: "interaction.status_update" },
      stop(1),
      complete("requires_action", { total_input_tokens: 12, total_output_tokens: 6, total_tokens: 18 }),
    ]) push(event);

    const raw = await reading;
    const chunks = raw.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    expect(chunks).toHaveLength(3);
    expect(partsOf(chunks[0])).toEqual([{ thought: true, text: "thinking" }]);
    expect(partsOf(chunks[1])).toEqual([{
      functionCall: { id: "call_2", name: "read_file", args: { Path: "b.txt" } },
    }]);
    expect(chunks[2].candidates[0].finishReason).toBe("STOP");
    expect(chunks[2].usageMetadata).toMatchObject({ promptTokenCount: 12, candidatesTokenCount: 6, totalTokenCount: 18 });
  });

  it("flushes valid chunks produced before a later invalid call sets folder.error in the same push", async () => {
    const encoder = new TextEncoder();
    let push;
    const source = new ReadableStream({
      start(controller) {
        push = event => controller.enqueue(encoder.encode(frame(event)));
        push(start(0, { type: "model_output", content: [{ text: "hello" }] }));
      },
    });
    proxyAwareFetch.mockResolvedValueOnce(upstream(source));
    const response = await run();
    expect(response.status).toBe(200);

    const reading = response.text();
    for (const event of [
      start(1, { type: "function_call", id: "call_ok", name: "ok_tool", arguments: {} }),
      start(2, { type: "function_call", id: "call_bad", name: "", arguments: {} }),
      complete("requires_action", { total_input_tokens: 1, total_output_tokens: 1, total_tokens: 2 }),
    ]) push(event);

    const raw = await reading;
    const chunks = raw.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    expect(chunks).toHaveLength(3);
    expect(partsOf(chunks[0])).toEqual([{ text: "hello" }]);
    expect(partsOf(chunks[1])).toEqual([{ functionCall: { id: "call_ok", name: "ok_tool", args: {} } }]);
    expect(chunks[2].error).toMatchObject({ code: 502, message: "Invalid Google AI plan function call" });
  });

  it("returns a JSON array response for native streamGenerateContent with alt=json", async () => {
    proxyAwareFetch.mockResolvedValueOnce(upstream([
      start(0, { type: "model_output", content: [{ text: "chunk-1" }] }),
      delta(0, { type: "text", text: "chunk-2" }),
      complete("completed", { total_input_tokens: 4, total_output_tokens: 2, total_tokens: 6 }),
    ].map(frame).join("")));

    const response = await run({
      credentials: {
        nativeGeminiPassthrough: true,
        nativeGeminiRequest: { query: [["alt", "json"]] },
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    const items = await response.json();
    expect(Array.isArray(items)).toBe(true);
    expect(items.length).toBe(3);
    expect(partsOf(items[0])).toEqual([{ text: "chunk-1" }]);
    expect(partsOf(items[1])).toEqual([{ text: "chunk-2" }]);
    expect(items[2].candidates[0].finishReason).toBe("STOP");
  });

  it.each([
    [FORMATS.OPENAI, '"error"', "data: [DONE]"],
    [FORMATS.CLAUDE, "event: error", "error"],
    [FORMATS.OPENAI_RESPONSES, "event: response.failed", "data: [DONE]"],
  ])("propagates mid-stream Gemini errors to translated %s clients instead of closing cleanly", async (sourceFormat, marker, tail) => {
    const onStreamComplete = vi.fn();
    const sse = [
      frame({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "partial" }] } }] }),
      frame({ error: { code: 503, message: "backend busy" } }),
    ].join("");

    const input = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        controller.close();
      },
    });
    const reader = input.pipeThrough(
      createSSETransformStreamWithLogger(FORMATS.GEMINI, sourceFormat, "google-ai-plan", null, null, "gemini-test", null, {}, onStreamComplete),
    ).getReader();
    let out = "";
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();

    expect(out).toContain("partial");
    expect(out).toContain(marker);
    expect(out).toContain("backend busy");
    expect(out).toContain(tail);
    expect(onStreamComplete).toHaveBeenCalledWith(
      expect.objectContaining({ error: { status: 503, error: "backend busy" } }),
      expect.anything(),
      expect.anything(),
    );
  });
});
