import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PerplexityWebExecutor } from "../../open-sse/executors/perplexity-web.js";

const user = (content) => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });
const system = (content) => ({ role: "system", content });
const credentials = { connectionId: "fixture-connection", apiKey: "fixture-cookie" };
const tools = [{ type: "function", function: { name: "original_tool" } }];
const summary = '<CONTEXT_SUMMARY>Current goal: "new".\nUse the new task.</CONTEXT_SUMMARY>';
let requests;

beforeEach(() => {
  requests = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const event = {
      backend_uuid: `fixture-uuid-${requests.length}`, status: "COMPLETED",
      blocks: [{ intended_usage: "markdown", markdown_block: { chunks: ["answer"], progress: "DONE" } }],
    };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }));
});
afterEach(() => vi.unstubAllGlobals());

async function send(executor, messages, options = {}) {
  const { model = "pplx-auto", stream = false, creds = credentials, ...body } = options;
  const { response } = await executor.execute({ model, body: { messages, ...body }, stream, credentials: creds });
  await response.text();
  return response.status;
}

it("bounds a long query structurally, keeps the head and question, and does not cache unsent history", async () => {
  const executor = new PerplexityWebExecutor();
  const history = [system("short rule"), user(summary), assistant('a"\\\n'.repeat(32000)), user("new question")];
  expect(await send(executor, history)).toBe(200);
  const first = requests[0];
  expect(first.query_str.length).toBeLessThanOrEqual(96000);
  const query = JSON.parse(first.query_str);
  expect(query.history[0]).toEqual(user(summary));
  expect(query.instructions).toContain("short rule");
  expect(query.query).toBe("new question");
  expect(first.params.query_str).toBe(first.query_str);
  expect(await send(executor, [...history, assistant("answer"), user("continue")])).toBe(200);
  expect(requests[1].params.last_backend_uuid).toBeNull();
});

it("rejects an oversized current question before the network boundary", async () => {
  const status = await send(new PerplexityWebExecutor(), [user('"'.repeat(96000))]);
  expect(status).toBeGreaterThanOrEqual(400);
  expect(status).toBeLessThan(500);
  expect(requests).toHaveLength(0);
});

it.each([false, true])("keeps an unchanged prefix hit and rejects changed scope (stream=%s)", async (stream) => {
  const executor = new PerplexityWebExecutor();
  const initial = [system(`rule-${stream}`), user(`initial-${stream}`)];
  const next = [...initial, assistant("answer"), user("continue")];
  expect(await send(executor, initial, { stream, tools })).toBe(200);
  expect(await send(executor, next, { stream, tools })).toBe(200);
  expect(requests[1].params.last_backend_uuid).toBe("fixture-uuid-1");
  expect(requests[1].query_str).toBe("continue");
  const changes = [
    [[system("changed rule"), ...next.slice(1)], { tools }],
    [next, { tools: [{ type: "function", function: { name: "other_tool" } }] }],
    [next, { tools, model: "pplx-opus" }],
    [next, { tools, creds: { connectionId: "another-connection", apiKey: "another-cookie" } }],
  ];
  for (const [messages, options] of changes) {
    expect(await send(executor, messages, { stream, ...options })).toBe(200);
    expect(requests.at(-1).params.last_backend_uuid).toBeNull();
    expect(JSON.parse(requests.at(-1).query_str).history).toHaveLength(2);
  }
});
