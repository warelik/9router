import { afterEach, expect, it, vi } from "vitest";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import * as proxy from "../../open-sse/utils/proxyFetch.js";

const model = "gpt-6.1-sol";
const routes = (fetch) => fetch.mock.calls.map(([url]) => new URL(url).pathname.replace("/backend-api/codex", ""));
const wire = (fetch, index) => JSON.parse(fetch.mock.calls[index][1].body);
const normal = "/responses";
const trigger = { type: "compaction_trigger" };
const isTrigger = (item) => item?.type === trigger.type;
const userMessage = { type: "message", role: "user", content: [{ type: "input_text", text: "current request" }] };
const send = (executor, connectionId, extra = {}) => executor.execute({
  model, body: { model, input: "current request", ...extra }, stream: true,
  credentials: { connectionId, accessToken: "fixture-token" },
});

function expectCompactWire(body) {
  expect(body.input.filter(isTrigger)).toEqual([trigger]);
  expect(body.input.at(-1)).toEqual(trigger);
  expect(body).not.toHaveProperty("_compact");
}

afterEach(() => vi.restoreAllMocks());

it("adapts only the compact request in an ordinary–compact–ordinary sequence", async () => {
  const fetch = vi.spyOn(proxy, "proxyAwareFetch").mockImplementation(async () => new Response(null));
  const executor = new CodexExecutor();
  await send(executor, "one");
  await send(executor, "two", { _compact: true });
  await send(executor, "three");
  expect(routes(fetch)).toEqual([normal, normal, normal]);
  expect(wire(fetch, 0).input.some(isTrigger)).toBe(false);
  expectCompactWire(wire(fetch, 1));
  expect(wire(fetch, 1).input[0].type).toBe("additional_tools");
  expect(wire(fetch, 1).input).toContainEqual(userMessage);
  expect(wire(fetch, 2).input.some(isTrigger)).toBe(false);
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
  expect(routes(fetch)).toEqual([normal, normal]);
  expectCompactWire(wire(fetch, 0));
  expect(wire(fetch, 1).input.some(isTrigger)).toBe(false);
});

it.each(["http", "sse"])("keeps exactly one compact trigger on a %s retry", async (layer) => {
  const initial = layer === "http"
    ? new Response(null, { status: 502 })
    : new Response('event: error\ndata: {"type":"error","error":{"type":"server_is_overloaded","message":"overloaded"}}\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  const fetch = vi.spyOn(proxy, "proxyAwareFetch").mockResolvedValueOnce(initial)
    .mockImplementation(async () => new Response(null));
  const executor = new CodexExecutor();
  executor.config = { ...executor.config, retry: { 502: { attempts: 1, delayMs: 0 }, 503: { attempts: 1, delayMs: 0 } } };
  const body = {
    model,
    _compact: true,
    input: [userMessage, { type: "web_search_call", status: "completed" }],
  };
  let result = await executor.execute({
    model, body, stream: true,
    credentials: { connectionId: `retry-${layer}`, accessToken: "fixture-token" },
  });
  if (layer === "sse") {
    expect(result.response.status).toBe(503);
    result = await executor.execute({
      model, body, stream: true,
      credentials: { connectionId: `retry-${layer}-failover`, accessToken: "fixture-token" },
    });
  }
  expect(result.response.status).toBe(200);
  expect(routes(fetch)).toEqual([normal, normal]);
  for (const [, init] of fetch.mock.calls) {
    const wireBody = JSON.parse(init.body);
    expectCompactWire(wireBody);
    expect(wireBody.tools.filter((tool) => tool.type === "web_search")).toHaveLength(1);
    expect(init.headers["x-openai-internal-codex-responses-lite"]).toBeUndefined();
  }
});

it("moves a duplicate or misplaced trigger to one final item only for the compact adapter", async () => {
  const fetch = vi.spyOn(proxy, "proxyAwareFetch").mockImplementation(async () => new Response(null));
  const executor = new CodexExecutor();
  await send(executor, "compact", { _compact: true, input: [trigger, userMessage, trigger] });
  expectCompactWire(wire(fetch, 0));
  expect(wire(fetch, 0).input.at(-2)).toEqual(userMessage);
  expect(routes(fetch)).toEqual([normal]);
});

it("leaves a client-supplied native trigger in ordinary Responses input", async () => {
  const fetch = vi.spyOn(proxy, "proxyAwareFetch").mockImplementation(async () => new Response(null));
  await send(new CodexExecutor(), "native", { input: [trigger, userMessage] });
  expect(routes(fetch)).toEqual([normal]);
  expect(wire(fetch, 0).input.slice(-2)).toEqual([trigger, userMessage]);
});
