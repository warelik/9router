import { afterEach, describe, expect, it, vi } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";

const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
const models = ["openai/invalid", "openai/missing", "openai/busy", "openai/no-credentials"];
const reply = (status, message, retryAfter, bodyRetryAfter) => Response.json(
  status === 200 ? { choices: [{ message: { content: message } }] } : { error: { message }, retryAfter: bodyRetryAfter },
  { status, headers: retryAfter == null ? {} : { "Retry-After": retryAfter } },
);
const combo = (handleSingleModel, holdMs, rest = {}) => handleComboChat({
  body: { model: "combo", messages: [{ role: "user", content: "hi" }] }, models, handleSingleModel, log,
  holdDeadlineAt: Date.now() + holdMs, ...rest,
});

afterEach(() => vi.useRealTimers());

describe("combo per-member retry schedule", () => {
  it("retries just the due member, including when the last member has no credentials", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const handle = vi.fn(async (_body, name) => {
      if (name === models[0]) return reply(400, "Request validation failed");
      if (name === models[1]) return reply(404, "Model not found");
      if (name === models[3]) return reply(404, "No active credentials for provider");
      return Date.now() < started + 4_000
        ? reply(503, "Busy", "4", new Date(started + 1_000).toISOString())
        : reply(200, "served");
    });
    const pending = combo(handle, 6_000);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(handle.mock.calls.map(([, model]) => model)).toEqual(models);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.status).toBe(200);
    expect(handle.mock.calls.map(([, model]) => model)).toEqual([...models, models[2]]);
  });

  it.each(["HTTP date", "JSON date"])("returns immediately with the earliest future retry (%s) beyond the deadline", async format => {
    vi.useFakeTimers();
    const now = Date.now();
    const reset = now + 60_000;
    const retryHeader = format === "HTTP date" ? new Date(reset).toUTCString() : "garbage";
    const handle = vi.fn(async (_body, model) => model === models[0]
      ? reply(429, "overloaded", "90")
      : reply(503, "busy", retryHeader, new Date(reset).toISOString()));
    const result = await combo(handle, 500, { models: models.slice(0, 2) });
    expect(Date.now()).toBe(now);
    expect(result.headers.get("Retry-After")).toBe("60");
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("aborts while waiting and does not replay an earlier permanent failure", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const handle = vi.fn(async (_body, model) => model === models[0] ? reply(404, "missing") : reply(503, "busy", "5"));
    const pending = combo(handle, 10_000, { models: models.slice(0, 2), clientSignal: controller.signal });
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await pending;
    expect(handle).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls back if an SSE read fails before content, or answers 502 if exhausted", async () => {
    const broken = () => new Response(new ReadableStream({
      pull(controller) { controller.error(new Error("broken stream")); },
    }), { headers: { "Content-Type": "text/event-stream" } });
    const handle = vi.fn(async (_body, model) => model === models[0] ? broken() : reply(200, "replacement"));
    const result = await combo(handle, 0, { models: models.slice(0, 2) });
    expect(result.status).toBe(200);
    await expect(result.text()).resolves.toContain("replacement");
    const failure = await combo(async () => broken(), 0, { models: models.slice(0, 1) });
    expect(failure.status).toBe(502);
    await expect(failure.text()).resolves.not.toContain("[DONE]");
  });
});
