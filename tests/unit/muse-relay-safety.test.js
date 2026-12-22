import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => {
  const muse = "muse/muse-spark-1.3-contributor";
  return {
    muse,
    combos: [{ name: "Outer", models: ["Inner", "openai/outer-backup"] }, { name: "Inner", models: [muse, "openai/inner-backup"] }],
    fetch: vi.fn(), select: vi.fn(), pools: vi.fn(), markUnavailable: vi.fn(), append: vi.fn(async () => {}),
  };
});
vi.mock("undici", async importOriginal => ({ ...await importOriginal(), fetch: fx.fetch }));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async name => fx.combos.find(c => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
  getProxyPools: fx.pools,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: () => ({ finish() {}, touch() {} }),
  appendRequestLog: fx.append,
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: fx.select,
  markAccountUnavailable: fx.markUnavailable,
  clearAccountError: vi.fn(),
  extractApiKey: () => null,
  isValidApiKey: async () => false,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
const { MUSE_WARP_PROXY, FETCH_CONNECT_TIMEOUT_MS, STREAM_STALL_TIMEOUT_MS } = await import("../../open-sse/config/runtimeConfig.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { getExecutor } = await import("../../open-sse/executors/index.js");
const { handleComboChat } = await import("../../open-sse/services/combo.js");
const relay = "https://fixture-relay.example.test/";
const target = "https://api.meta.ai/v1/responses";
const encoder = new TextEncoder();
const completed = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
const tool = 'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"tool-fixture","type":"function_call","call_id":"call-fixture","name":"lookup"}}\n\n';
const sse = body => new Response(body, { headers: { "Content-Type": "text/event-stream" } });
const networkError = code => new TypeError("fetch failed", { cause: Object.assign(new Error("fixture"), { code }) });
const config = { strictProxy: true, museCloudflareRelay: true, vercelRelayUrl: relay };
const request = (signal, model = "Outer", stream = true) => new Request("http://localhost/v1/responses", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model, stream, input: "fixture", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] }),
  signal,
});
const run = (signal, model, stream) => handleChat(request(signal, model, stream), null, { sourceFormatOverride: FORMATS.OPENAI_RESPONSES });

beforeEach(() => {
  vi.clearAllMocks();
  fx.fetch.mockReset().mockRejectedValue(new Error("unexpected fixture fetch"));
  fx.pools.mockResolvedValue([{ type: "http", isActive: true, strictProxy: true, proxyUrl: MUSE_WARP_PROXY }]);
  fx.select.mockImplementation(async (_provider, exclusions) => {
    const id = ["first", "second", "third"].find(key => !exclusions?.has(key));
    return id ? { connectionId: id, accessToken: `fixture-${id}`, providerSpecificData: config } : null;
  });
  fx.markUnavailable.mockResolvedValue({ shouldFallback: true });
});
afterEach(() => vi.useRealTimers());

it("switches once to the exact SOCKS reserve on DNS failure with the same body, auth and signal", async () => {
  fx.fetch.mockRejectedValueOnce(networkError("ENOTFOUND")).mockResolvedValueOnce(sse(completed));
  const resolveMuseReserve = vi.fn(async () => MUSE_WARP_PROXY);
  const onMuseRoute = vi.fn();
  const signal = new AbortController().signal;
  await proxyAwareFetch(target, {
    method: "POST", body: '{"input":"fixture"}', signal,
    headers: { Authorization: "Bearer fixture", "X-Relay-Path": "/untrusted", "X-Opera-Trace": "untrusted", "Proxy-Authorization": "untrusted" },
  }, { ...config, resolveMuseReserve, onMuseRoute });
  expect(resolveMuseReserve).toHaveBeenCalledTimes(1);
  expect(fx.fetch).toHaveBeenCalledTimes(2);
  const [[firstURL, first], [nextURL, next]] = fx.fetch.mock.calls;
  expect([firstURL, nextURL]).toEqual([relay, target]);
  expect(first.headers.get("x-relay-path")).toBe("/v1/responses");
  expect(next.headers.get("authorization")).toBe(first.headers.get("authorization"));
  for (const header of ["x-relay-target", "x-relay-path", "x-opera-trace", "proxy-authorization"]) expect(next.headers.has(header)).toBe(false);
  expect(first).toMatchObject({ signal, redirect: "error", body: next.body });
  expect(next).toMatchObject({ signal, redirect: "error", dispatcher: expect.any(Object) });
  expect(onMuseRoute.mock.calls).toEqual([["relay"], ["warp"]]);
});

it("does not start the reserve if the client aborts during pool lookup", async () => {
  const client = new AbortController();
  fx.fetch.mockRejectedValueOnce(networkError("ECONNREFUSED"));
  const resolveMuseReserve = vi.fn(async () => { client.abort(); return MUSE_WARP_PROXY; });
  await expect(proxyAwareFetch(target, { body: "{}", signal: client.signal }, { ...config, resolveMuseReserve })).rejects.toThrow("fetch failed");
  expect(resolveMuseReserve).toHaveBeenCalledTimes(1);
  expect(fx.fetch).toHaveBeenCalledTimes(1);
});

it.each([
  { pools: [] },
  { pools: [{ type: "http", isActive: false, strictProxy: true, proxyUrl: MUSE_WARP_PROXY }] },
  { pools: [{ type: "cloudflare", isActive: true, strictProxy: true, proxyUrl: MUSE_WARP_PROXY }] },
])("fails closed without an active HTTP-type reserve (%j)", async ({ pools }) => {
  fx.pools.mockResolvedValue(pools);
  fx.fetch.mockRejectedValueOnce(networkError("ENOTFOUND"));
  const response = await run();
  expect(response.status).toBe(502);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(fx.pools).toHaveBeenCalledTimes(1);
  expect(fx.fetch).toHaveBeenCalledTimes(1);
  expect(fx.markUnavailable).not.toHaveBeenCalled();
});

it("uses an active HTTP-type reserve from pool selection without selecting another account", async () => {
  fx.fetch.mockRejectedValueOnce(networkError("ENOTFOUND")).mockResolvedValueOnce(sse(completed));
  const response = await run();
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("response.completed");
  expect(fx.select).toHaveBeenCalledTimes(1);
  expect(fx.fetch.mock.calls.map(([url, options]) => [url, options.headers.get("authorization")])).toEqual([
    [relay, "Bearer fixture-first"], [target, "Bearer fixture-first"],
  ]);
});

it("returns a buffered Responses EOF failure through nested combos without replay", async () => {
  fx.fetch.mockResolvedValueOnce(sse('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n'));
  const response = await run(undefined, undefined, false);
  expect(response.status).toBe(502);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect((await response.json()).error.message).toMatch(/without a successful terminal|failed to convert/i);
  expect(fx.select).toHaveBeenCalledTimes(1);
  expect(fx.fetch).toHaveBeenCalledTimes(1);
  expect(fx.pools).not.toHaveBeenCalled();
  expect(fx.markUnavailable).not.toHaveBeenCalled();
});

it("returns the original HTTP 524 through account selection and nested combos", async () => {
  vi.useFakeTimers();
  const executor = getExecutor("muse");
  const config = executor.config;
  executor.config = { ...config, timeoutMs: 130_000 };
  const cancel = vi.fn();
  fx.fetch.mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 125_000));
    return new Response(new ReadableStream({ cancel }), { status: 524, headers: { "Content-Type": "text/html" } });
  });
  const pending = run();
  let response;
  try {
    await vi.advanceTimersByTimeAsync(125_000);
    response = await pending;
  } finally {
    executor.config = config;
  }
  expect(response.status).toBe(524);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(await response.text()).toContain("generation outcome unknown");
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(fx.append).toHaveBeenCalledWith(expect.objectContaining({ status: "FAILED 524" }));
  expect(fx.select).toHaveBeenCalledTimes(1);
  expect(fx.fetch).toHaveBeenCalledTimes(1);
  expect(fx.pools).not.toHaveBeenCalled();
  expect(fx.markUnavailable).not.toHaveBeenCalled();
});

it("never rotates after an ambiguous reset after send", async () => {
  fx.fetch.mockRejectedValueOnce(networkError("ECONNRESET"));
  const response = await run();
  expect(response.status).toBe(502);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(fx.fetch).toHaveBeenCalledTimes(1);
  expect(fx.pools).not.toHaveBeenCalled();
  expect(fx.markUnavailable).not.toHaveBeenCalled();
});

it("retains normal 429 failover, with sequential accounts on the primary", async () => {
  fx.fetch.mockResolvedValueOnce(Response.json({ error: { message: "rate limit" } }, { status: 429 })).mockResolvedValueOnce(sse(completed));
  const response = await run(undefined, fx.muse);
  expect(response.status).toBe(200);
  await response.text();
  expect(fx.fetch.mock.calls.map(([url, options]) => [url, options.headers.get("authorization")])).toEqual([
    [relay, "Bearer fixture-first"], [relay, "Bearer fixture-second"],
  ]);
  expect(fx.pools).not.toHaveBeenCalled();
});

it("does not start another request when headers time out", async () => {
  vi.useFakeTimers();
  fx.fetch.mockImplementationOnce((_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const pending = run();
  await vi.advanceTimersByTimeAsync(FETCH_CONNECT_TIMEOUT_MS + 1);
  const response = await pending;
  expect(response.status).toBe(504);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(fx.fetch).toHaveBeenCalledTimes(1);
  expect(fx.pools).not.toHaveBeenCalled();
});

it.each([false, true])("never duplicates generation on stream stall (tool started=%s)", async started => {
  vi.useFakeTimers();
  fx.fetch.mockResolvedValueOnce(sse(new ReadableStream({
    start(controller) { if (started) controller.enqueue(encoder.encode(tool)); },
  })));
  const response = await run();
  expect(response.headers.get("x-should-retry")).toBe("false");
  const text = response.text();
  await vi.advanceTimersByTimeAsync(STREAM_STALL_TIMEOUT_MS + 1);
  const wire = await text;
  expect(wire).toContain("response.failed");
  expect(wire.split("call-fixture").length - 1).toBe(started ? 1 : 0);
  expect(fx.fetch).toHaveBeenCalledTimes(1);
  expect(fx.pools).not.toHaveBeenCalled();
});

it.each(["wait", "peek"])("does not dispatch a further combo member after cancellation during %s", async stage => {
  vi.useFakeTimers();
  const client = new AbortController();
  let upstream;
  let markWaiting;
  const waiting = new Promise(resolve => { markWaiting = resolve; });
  const first = stage === "wait"
    ? Response.json({ error: { message: "busy" } }, { status: 429, headers: { "Retry-After": "1" } })
    : sse(new ReadableStream({ start(controller) { upstream = controller; } }));
  const handleSingleModel = vi.fn(async () => first);
  const result = handleComboChat({
    body: {}, models: stage === "wait" ? ["muse/first"] : ["muse/first", "muse/backup"],
    handleSingleModel, clientSignal: client.signal,
    holdDeadlineAt: Date.now() + 4000,
    log: { info: (_tag, message) => { if (message.includes("waiting")) markWaiting(); }, warn() {} },
  });
  if (stage === "wait") await waiting;
  else await vi.advanceTimersByTimeAsync(1);
  client.abort("fixture abort");
  if (stage === "peek") upstream.close();
  await expect(result).resolves.toMatchObject({ status: 499 });
  expect(handleSingleModel).toHaveBeenCalledTimes(1);
});
