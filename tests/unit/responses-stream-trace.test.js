import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import { createStreamTrace, normalizeTraceId } from "../../open-sse/utils/streamTrace.js";
import { saveStreamTrace } from "../../src/lib/db/repos/streamTraceRepo.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  trackPendingRequest: vi.fn(),
}));
vi.mock("../../open-sse/utils/requestLogger.js", async importOriginal => ({
  ...await importOriginal(),
  createRequestLogger: async () => ({ logRawRequest() {}, logTargetRequest() {}, logError() {} }),
}));

const encoder = new TextEncoder();
const format = FORMATS.OPENAI_RESPONSES;
const traceId = "f".repeat(32) + ".2";
const event = (type, data) => encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const delta = event("response.output_text.delta", { delta: "private text" });
const terminal = (kind, usage) => event(`response.${kind}`, { response: { status: kind, id: "private-id", usage } });
const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13, input_tokens_details: { cached_tokens: 4 } };
const usageTrace = { inputTokens: 10, outputTokens: 3, totalTokens: 13, cachedTokens: 4 };
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  ["AbortError", false, 502, "network"],
  ["TimeoutError", false, 504, "timeout"],
  ["AbortError", true, 499, "client_signal"],
])("classifies pre-headers %s (client signalled=%s)", async (name, clientAborts, status, cause) => {
  const client = new AbortController();
  const save = vi.fn();
  const execute = vi.spyOn(CodexExecutor.prototype, "execute").mockImplementationOnce(async () => {
    if (clientAborts) client.abort();
    throw new DOMException("private transport error", name);
  });
  const result = await handleChatCore({
    body: { input: "fixture", stream: true },
    modelInfo: { provider: "codex", model: "gpt-5.5" },
    sourceFormatOverride: format, clientSignal: client.signal, traceId, saveStreamTrace: save,
    credentials: { accessToken: "fixture-access" }, log: {},
  });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(result.status).toBe(status);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    traceId, status, cause, downstreamEnqueued: false, headersMs: undefined,
  }));
  expect(JSON.stringify(save.mock.calls)).not.toContain("private");
});

async function fixture({ userAgent = "codex-cli", stallTimeoutMs = 1500 } = {}) {
  const client = new AbortController();
  let upstream;
  const cancelUpstream = vi.fn();
  const providerResponse = new Response(new ReadableStream({
    start(controller) { upstream = controller; },
    cancel: cancelUpstream,
  }), { headers: { "Content-Type": "text/event-stream", "x-request-id": "private-request-id" } });
  const save = vi.fn();
  const complete = vi.fn();
  const log = { line: vi.fn(), errorLine: vi.fn() };
  const requestStartTime = Date.now();
  const streamTrace = createStreamTrace({
    traceId, requestStartTime, connectionId: "private-account-id",
    proxyOptions: { vercelRelayUrl: "https://private-relay.test" }, save,
  });
  streamTrace.headers(providerResponse);
  const { response } = await handleStreamingResponse({
    providerResponse, provider: "codex", model: "private-model", userAgent, body: { input: [] }, stream: true,
    sourceFormat: format, targetFormat: format, requestStartTime, log, streamTrace, stallTimeoutMs,
    onStreamComplete: complete,
    streamController: createStreamController({ provider: "codex", clientSignal: client.signal, log }),
  });
  const record = async () => {
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(complete).toHaveBeenCalledTimes(1);
    const value = JSON.parse(JSON.stringify(save.mock.calls[0][0]));
    expect(JSON.stringify(value)).not.toContain("private");
    expect(value).toMatchObject({ traceId, transport: "relay", upstreamStatus: 200 });
    for (const field of ["accountFingerprint", "providerRequestFingerprint"]) expect(value[field]).toMatch(/^[a-f0-9]{16}$/);
    return value;
  };
  return { upstream, response, client, complete, record, cancelUpstream };
}

it.each([false, true])("records verified upstream disconnect (midstream=%s)", async midstream => {
  const f = await fixture();
  const reader = f.response.body.getReader();
  if (midstream) {
    f.upstream.enqueue(delta);
    await reader.read();
  }
  f.upstream.error(new DOMException("private abort", "AbortError"));
  for (let result = await reader.read(); !result.done; result = await reader.read()) {}
  const actual = await f.record();
  expect(actual).toMatchObject({ cause: "upstream_disconnect", status: 504, missingTerminal: true });
  if (midstream) expect(actual).toMatchObject({ lastEvent: "response.output_text.delta", downstreamEnqueued: true });
  else expect(actual).not.toHaveProperty("firstEventMs");
});

it.each(["client_signal", "downstream_cancel", "read_timeout"])("records %s with an upstream read still pending", async cause => {
  const f = await fixture({ stallTimeoutMs: cause === "read_timeout" ? 40 : 1500 });
  const reader = f.response.body.getReader();
  f.upstream.enqueue(delta);
  await reader.read();
  if (cause === "downstream_cancel") await reader.cancel("private cancel reason");
  else {
    const pending = reader.read();
    if (cause === "client_signal") f.client.abort("private client reason");
    for (let result = await pending; !result.done; result = await reader.read()) {}
  }
  expect(await f.record()).toMatchObject({
    cause, status: cause === "read_timeout" ? 504 : 499, downstreamEnqueued: true, missingTerminal: true,
  });
  expect(f.cancelUpstream).toHaveBeenCalledTimes(1);
});

it("sanitizes unknown events and distinguishes clean EOF without a terminal", async () => {
  const f = await fixture();
  f.upstream.enqueue(event("response.private-injection", { id: "private-data" }));
  f.upstream.close();
  expect(await f.response.text()).toContain("response.failed");
  expect(await f.record()).toMatchObject({ cause: "upstream_eof", lastEvent: "other", missingTerminal: true });
  expect(normalizeTraceId("private supplied id")).toMatch(/^[a-f0-9]{32}\.1$/);
});

it("clears the stall watchdog on client abort while outgoing data is backpressured", async () => {
  vi.useFakeTimers();
  try {
    const f = await fixture({ stallTimeoutMs: 1000 });
    f.upstream.enqueue(delta);
    await vi.advanceTimersByTimeAsync(1);
    f.client.abort("private client reason");
    expect(vi.getTimerCount()).toBe(0);
    const wire = await f.response.text();
    const actual = await f.record();
    expect(actual).toMatchObject({ cause: "client_signal", status: 499, missingTerminal: true, downstreamEnqueued: true });
    expect(wire.match(/event: response.failed/g)).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["codex-cli", "test-client"])("records observed terminal usage without changing accounting (%s)", async userAgent => {
  for (const kind of ["failed", "incomplete", "completed"]) {
    const f = await fixture({ userAgent });
    f.upstream.enqueue(terminal(kind, usage));
    const reader = f.response.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain(`response.${kind}`);
    if (kind === "completed") await reader.cancel("private post-terminal cancel");
    else {
      f.upstream.close();
      for (let result = await reader.read(); !result.done; result = await reader.read()) {}
    }
    expect(await f.record()).toMatchObject({
      cause: `response_${kind}`, lastEvent: `response.${kind}`, usage: usageTrace,
      status: kind === "failed" ? 502 : 200, downstreamEnqueued: true, missingTerminal: false,
    });
    if (kind === "failed") expect(f.complete.mock.calls[0][1]).toBeNull();
  }
});

it("retains only recent bounded scalar records independent of other SQLite scopes", async () => {
  const sql = new DatabaseSync(":memory:");
  sql.exec("CREATE TABLE kv(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key))");
  const db = {
    transaction(callback) {
      sql.exec("BEGIN");
      try { callback(); sql.exec("COMMIT"); }
      catch (error) { sql.exec("ROLLBACK"); throw error; }
    },
    run: (query, args) => sql.prepare(query).run(...args),
  };
  const input = { traceId, attemptId: "a".repeat(32), request: "private raw body", usage: { inputTokens: 2, text: "private" } };
  const loadAdapter = vi.fn(async () => db);
  const now = 2 * 86_400_000;
  try {
    vi.stubEnv("ENABLE_REQUEST_LOGS", undefined);
    await saveStreamTrace(input, { now, loadAdapter });
    expect(loadAdapter).not.toHaveBeenCalled();
    vi.stubEnv("ENABLE_REQUEST_LOGS", "true");
    sql.exec("INSERT INTO kv VALUES ('unrelated','0000000000000000','keep'), ('streamTrace','0000000000000000-old','stale')");
    const insert = sql.prepare("INSERT INTO kv VALUES ('streamTrace',?,'seed')");
    for (let i = 1; i <= 4096; i++) insert.run(String(now - i).padStart(16, "0") + "-seed");
    await saveStreamTrace(input, { now, loadAdapter });
    const rows = sql.prepare("SELECT key,value FROM kv WHERE scope='streamTrace' ORDER BY key DESC").all();
    expect(rows).toHaveLength(4096);
    expect(rows.at(-1).key).toBe(String(now - 4095).padStart(16, "0") + "-seed");
    expect(JSON.parse(rows[0].value)).toMatchObject({ traceId, usage: { inputTokens: 2 } });
    expect(rows[0].value).not.toContain("private");
    expect(sql.prepare("SELECT value FROM kv WHERE scope='unrelated'").get().value).toBe("keep");
  } finally {
    sql.close();
  }
});
