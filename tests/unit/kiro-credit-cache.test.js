import { describe, it, expect, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const { KiroExecutor, estimateKiroCacheRead } = await import("../../open-sse/executors/kiro.js");
import { crc32 } from "../../open-sse/utils/awsEventStream.js";
import { kiroToClaudeResponse } from "../../open-sse/translator/response/kiro-to-claude.js";

// Live Kiro measurements (2026-12-14): one 41k-token history prefix in one
// conversation, sent cold and then again warm. Kiro reports only credits.
const SONNET_COLD = { kiro_credits: 0.32919401731343284, prompt_tokens: 41201, completion_tokens: 1 };
const SONNET_WARM = { kiro_credits: 0.08946819641791048, prompt_tokens: 41201, completion_tokens: 1 };
const OPUS_COLD = { kiro_credits: 0.5070045731343283, prompt_tokens: 41245, completion_tokens: 1 };
const OPUS_WARM = { kiro_credits: 0.13779263283582094, prompt_tokens: 41245, completion_tokens: 1 };

const enc = new TextEncoder();

function header(name, value) {
  const n = enc.encode(name);
  const v = enc.encode(value);
  const out = new Uint8Array(4 + n.length + v.length);
  out[0] = n.length;
  out.set(n, 1);
  out[1 + n.length] = 7;
  new DataView(out.buffer).setUint16(2 + n.length, v.length, false);
  out.set(v, 4 + n.length);
  return out;
}

function frame(eventType, payload) {
  const headers = [header(":message-type", "event"), header(":event-type", eventType), header(":content-type", "application/json")];
  const headersLen = headers.reduce((s, h) => s + h.length, 0);
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headersLen + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total, false);
  view.setUint32(4, headersLen, false);
  view.setUint32(8, crc32(out.subarray(0, 8)), false);
  let off = 12;
  for (const h of headers) { out.set(h, off); off += h.length; }
  out.set(body, off);
  view.setUint32(total - 4, crc32(out.subarray(0, total - 4)), false);
  return out;
}

async function finalUsage(credits) {
  const frames = [
    frame("assistantResponseEvent", { content: "OK" }),
    frame("metadataEvent", { stopReason: "END_TURN" }),
    frame("meteringEvent", { usage: credits, unit: "credit" }),
    frame("contextUsageEvent", { contextUsagePercentage: 4.12 })
  ];
  const raw = new Response(new ReadableStream({
    start(c) { for (const f of frames) c.enqueue(f); c.close(); }
  }), { status: 200 });
  const text = await new KiroExecutor().transformEventStreamToSSE(raw, "claude-sonnet-5.5").text();
  const usages = text.split("\n").filter(l => l.startsWith("data: ") && l.includes('"usage"'))
    .map(l => JSON.parse(l.slice(6)).usage);
  return usages[usages.length - 1];
}

describe("Kiro cache reads derived from charged credits", () => {
  it("reports no cache for cold turns and a full prefix for warm turns", () => {
    expect(estimateKiroCacheRead(SONNET_COLD, "claude-sonnet-5.5")).toBeLessThan(100);
    expect(estimateKiroCacheRead(OPUS_COLD, "claude-opus-5.5")).toBeLessThan(100);
    expect(estimateKiroCacheRead(SONNET_WARM, "claude-sonnet-5.5")).toBe(41201);
    expect(estimateKiroCacheRead(OPUS_WARM, "claude-opus-5.5")).toBe(41245);
  });

  it("leaves uncalibrated models and upstream-reported cache untouched", () => {
    expect(estimateKiroCacheRead(SONNET_WARM, "claude-haiku-5.5")).toBe(0);
    expect(estimateKiroCacheRead({ ...SONNET_WARM, cache_read_input_tokens: 5 }, "claude-sonnet-5.5")).toBe(0);
    expect(estimateKiroCacheRead({ prompt_tokens: 41201, completion_tokens: 1 }, "claude-sonnet-5.5")).toBe(0);
  });

  it("emits the estimate on the stream and Claude input_tokens excludes it", async () => {
    const cold = await finalUsage(SONNET_COLD.kiro_credits * 1.01);
    expect(cold.cache_read_input_tokens).toBeUndefined();

    const warm = await finalUsage(SONNET_WARM.kiro_credits);
    expect(warm.cache_read_input_tokens).toBeGreaterThan(warm.prompt_tokens * 0.99);

    const state = {};
    kiroToClaudeResponse({ choices: [{ index: 0, delta: { content: "OK" } }], usage: warm }, state);
    const events = kiroToClaudeResponse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: warm }, state) || [];
    const usage = events.find(e => e.type === "message_delta")?.usage;
    expect(usage.cache_read_input_tokens).toBe(warm.cache_read_input_tokens);
    expect(usage.input_tokens).toBe(warm.prompt_tokens - warm.cache_read_input_tokens);
  });
});
