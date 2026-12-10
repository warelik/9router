import { describe, expect, it } from "vitest";

import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { parseUpstreamError } from "../../open-sse/utils/error.js";

const AISTUDIO_DAILY_LIMIT_429 = JSON.stringify({
  error: {
    code: 429,
    message: "All available accounts for model gemini-4-neon are cooling down; Daily limit: You exceeded your current quota. Please retry in 16h7m51s.",
    status: "RESOURCE_EXHAUSTED",
    details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "546s" }],
  },
});

const jsonResponse = (status, body) => new Response(body, {
  status,
  headers: { "content-type": "application/json" },
});

describe("Google RPC retry hints in upstream errors", () => {
  it("turns AIStudio RetryInfo.retryDelay into the account reset time", async () => {
    const startedAt = Date.now();
    const parsed = await parseUpstreamError(
      jsonResponse(429, AISTUDIO_DAILY_LIMIT_429),
      new DefaultExecutor("aistudio"),
    );
    const finishedAt = Date.now();

    expect(parsed.statusCode).toBe(429);
    expect(parsed.resetsAtMs).toBeTypeOf("number");
    expect(parsed.resetsAtMs - startedAt).toBeGreaterThanOrEqual(546_000);
    expect(parsed.resetsAtMs - finishedAt).toBeLessThanOrEqual(546_000);
  });

  it("does not invent a reset time for a plain 429", async () => {
    const parsed = await parseUpstreamError(jsonResponse(429, JSON.stringify({
      error: { code: 429, message: "rate limited", status: "RESOURCE_EXHAUSTED" },
    })));

    expect(parsed.statusCode).toBe(429);
    expect(parsed.resetsAtMs).toBeUndefined();
  });

  it("ignores RetryInfo outside a 429 response", async () => {
    const parsed = await parseUpstreamError(jsonResponse(400, AISTUDIO_DAILY_LIMIT_429));

    expect(parsed.statusCode).toBe(400);
    expect(parsed.resetsAtMs).toBeUndefined();
  });
});
