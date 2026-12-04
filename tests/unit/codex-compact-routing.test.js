import { afterEach, expect, it, vi } from "vitest";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import * as proxy from "../../open-sse/utils/proxyFetch.js";

const model = "gpt-6.1-sol";
const routes = (fetch) => fetch.mock.calls.map(([url]) => new URL(url).pathname.replace("/backend-api/codex", ""));
const normal = "/responses";
const compact = "/responses/compact";
const send = (executor, connectionId, extra = {}) => executor.execute({
  model, body: { model, input: "current request", ...extra }, stream: true,
  credentials: { connectionId, accessToken: "fixture-token" },
});

afterEach(() => vi.restoreAllMocks());

it("selects the endpoint of the current Codex request, not the preceding one", async () => {
  const fetch = vi.spyOn(proxy, "proxyAwareFetch").mockImplementation(async () => new Response(null));
  const executor = new CodexExecutor();
  await send(executor, "one");
  await send(executor, "two", { _compact: true });
  await send(executor, "three");
  expect(routes(fetch)).toEqual([normal, compact, normal]);
  expect(executor.buildUrl(model, true)).toMatch(/\/responses$/);
  for (const [, init] of fetch.mock.calls) expect(JSON.parse(init.body)).not.toHaveProperty("_compact");
});

it("does not borrow compact mode between overlapping sends", async () => {
  const inFlight = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fetch = vi.spyOn(proxy, "proxyAwareFetch")
    .mockImplementationOnce(() => { inFlight.resolve(); return release.promise; })
    .mockImplementation(async () => new Response(null));
  const executor = new CodexExecutor();
  const first = send(executor, "compact-connection", { _compact: true });
  try {
    await inFlight.promise;
    await send(executor, "normal-connection");
  } finally {
    release.resolve(new Response(null));
    await first;
  }
  expect(routes(fetch)).toEqual([compact, normal]);
});

it.each(["http", "sse"])("keeps compact URL and tool policy on a %s retry", async (layer) => {
  const initial = layer === "http"
    ? new Response(null, { status: 502 })
    : new Response('event: error\ndata: {"type":"error","error":{"type":"server_is_overloaded","message":"overloaded"}}\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  const fetch = vi.spyOn(proxy, "proxyAwareFetch").mockResolvedValueOnce(initial)
    .mockImplementation(async () => new Response(null));
  const executor = new CodexExecutor();
  executor.config = { ...executor.config, retry: { 502: { attempts: 1, delayMs: 0 }, 503: { attempts: 1, delayMs: 0 } } };
  const result = await send(executor, `retry-${layer}`, {
    _compact: true,
    input: [{ role: "user", content: [{ type: "input_text", text: "compact now" }] }, { type: "web_search_call", status: "completed" }],
  });
  expect(result.response.status).toBe(200);
  expect(routes(fetch)).toEqual([compact, compact]);
  for (const [, init] of fetch.mock.calls) {
    const body = JSON.parse(init.body);
    expect(body).not.toHaveProperty("_compact");
    expect(body.tools ?? []).not.toContainEqual({ type: "web_search" });
  }
});
