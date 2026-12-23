import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
  appendRequestLog: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: mocks.proxyAwareFetch,
}));
vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: mocks.appendRequestLog.mockResolvedValue(undefined),
}));

const { getMuseUsage, recordMuseSubscriptionUsage, clearMuseUsageCacheForTests } = await import(
  "../../open-sse/services/usage/muse.js"
);
const { getUsageForProvider } = await import("../../open-sse/services/usage.js");
const { createPassthroughStreamWithLogger, createSSETransformStreamWithLogger } = await import(
  "../../open-sse/utils/stream.js"
);
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { parseQuotaData } = await import(
  "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js"
);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function pumpStream(inputText, transform) {
  const input = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(inputText));
      controller.close();
    },
  });
  const reader = input.pipeThrough(transform).getReader();
  let out = "";
  const decoder = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

describe("Muse subscription usage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.appendRequestLog.mockResolvedValue(undefined);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T18:00:00Z"));
    clearMuseUsageCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads subs_usage from POST /muse-code/key with proxyOptions and formats quotas", async () => {
    const proxyOptions = { vercelRelayUrl: "https://relay.example.com", strictProxy: false };
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      is_subs_active: true,
      subs_tier_name: "Muse Code Max Usage",
      subs_usage: {
        tier: "28367280949604159",
        window: { used_percent: 6, window_duration_mins: 300, resets_at: 1798062060 },
        weekly: { used_percent: 64, resets_at: 1798416000 },
      },
    }));

    const result = await getUsageForProvider(
      {
        id: "muse-conn-1",
        provider: "muse",
        authType: "oauth",
        accessToken: "LLM|abc",
        providerSpecificData: { oauthAccessToken: "dca:test", subscriptionTier: "Muse Code Max Usage" },
      },
      proxyOptions,
    );

    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(mocks.proxyAwareFetch).toHaveBeenCalledWith(
      "https://api.meta.ai/muse-code/key",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Accept: "application/json",
          Authorization: "Bearer dca:test",
          "Content-Type": "application/json",
          "x-api-version": "1.0.0",
        }),
        body: JSON.stringify({ onboard: false }),
        redirect: "error",
      }),
      proxyOptions,
    );
    expect(result).toEqual({
      plan: "Muse Code Max Usage",
      quotas: {
        "session (5h)": {
          name: "Session (5h)",
          used: 6,
          total: 100,
          remaining: 94,
          remainingPercentage: 94,
          resetAt: new Date(1798062060 * 1000).toISOString(),
          unlimited: false,
        },
        "weekly (7d)": {
          name: "Weekly (7d)",
          used: 64,
          total: 100,
          remaining: 36,
          remainingPercentage: 36,
          resetAt: new Date(1798416000 * 1000).toISOString(),
          unlimited: false,
        },
      },
    });

    const parsed = parseQuotaData("muse", result);
    expect(parsed.map((q) => q.name)).toEqual(["Session (5h)", "Weekly (7d)"]);

    // Subsequent call within TTL uses cache instead of calling Meta again
    const cached = await getMuseUsage({
      id: "muse-conn-1",
      providerSpecificData: { oauthAccessToken: "dca:test" },
    });
    expect(cached).toEqual(result);
    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(1);

    // force=true bypasses TTL cache
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      is_subs_active: true,
      subs_tier_name: "Muse Code Max Usage",
      subs_usage: {
        window: { used_percent: 10, window_duration_mins: 300, resets_at: 1798062060 },
        weekly: { used_percent: 65, resets_at: 1798416000 },
      },
    }));
    const forced = await getMuseUsage(
      { id: "muse-conn-1", providerSpecificData: { oauthAccessToken: "dca:test" } },
      proxyOptions,
      { force: true },
    );
    expect(forced.quotas["session (5h)"].used).toBe(10);
    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(2);
  });

  it("returns 0%-used rows with emptyMessage for active subscriber without subs_usage", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      is_subs_active: true,
      subs_tier_name: "Muse Code Max Usage",
    }));

    const result = await getMuseUsage({
      id: "muse-fresh",
      providerSpecificData: { oauthAccessToken: "dca:fresh", subscriptionTier: "Muse Code Max Usage" },
    });

    expect(result.plan).toBe("Muse Code Max Usage");
    expect(result.quotas["session (5h)"]).toMatchObject({
      used: 0,
      remaining: 100,
      emptyMessage: "No active window",
    });
    expect(result.quotas["weekly (7d)"]).toMatchObject({
      used: 0,
      remaining: 100,
      emptyMessage: "No active window",
    });
  });

  it("captures response.subscription_usage passively in passthrough and translate streams", async () => {
    const sse = [
      "event: response.subscription_usage",
      'data: {"type":"response.subscription_usage","subscription":{"tier":"t1","window":{"used_percent":4,"window_duration_mins":300,"resets_at":1798062060},"weekly":{"used_percent":63,"resets_at":1798416000}}}',
      "",
      "event: response.completed",
      'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}',
      "",
      "",
    ].join("\n");

    const passOut = await pumpStream(
      sse,
      createPassthroughStreamWithLogger("muse", null, "muse-ember-1.1", "muse-pass-1"),
    );
    expect(passOut).toContain("response.subscription_usage");
    const passUsage = await getMuseUsage({
      id: "muse-pass-1",
      providerSpecificData: { oauthAccessToken: "dca:p1", subscriptionTier: "Muse Code Max Usage" },
    });
    expect(mocks.proxyAwareFetch).not.toHaveBeenCalled();
    expect(passUsage.quotas["session (5h)"].used).toBe(4);
    expect(passUsage.quotas["weekly (7d)"].used).toBe(63);

    await pumpStream(
      sse,
      createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI_RESPONSES, "muse", null, null, "muse-ember-1.1", "muse-tx-1"),
    );
    const txUsage = await getMuseUsage({
      id: "muse-tx-1",
      providerSpecificData: { oauthAccessToken: "dca:p2" },
    });
    expect(mocks.proxyAwareFetch).not.toHaveBeenCalled();
    expect(txUsage.quotas["session (5h)"].used).toBe(4);
  });

  it("applies 429 cooldown and falls back to passive observation", async () => {
    recordMuseSubscriptionUsage("muse-rl", {
      window: { used_percent: 12, window_duration_mins: 300, resets_at: 1798062060 },
      weekly: { used_percent: 50, resets_at: 1798416000 },
    }, { tierName: "Muse Code Max Usage" });

    // Expire freshness so force/expired path attempts network
    vi.advanceTimersByTime(120_000);
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({ error: "rate limited" }, 429));

    const first = await getMuseUsage({
      id: "muse-rl",
      providerSpecificData: { oauthAccessToken: "dca:rl" },
    });
    expect(first.quotas["session (5h)"].used).toBe(12);
    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(1);

    // Cooldown skips network even on force
    const second = await getMuseUsage(
      { id: "muse-rl", providerSpecificData: { oauthAccessToken: "dca:rl" } },
      null,
      { force: true },
    );
    expect(second.quotas["session (5h)"].used).toBe(12);
    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it("returns auth error on 401 and pay-as-you-go message without oauthAccessToken", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({}, 401));
    expect(await getMuseUsage({
      id: "muse-401",
      providerSpecificData: { oauthAccessToken: "dca:bad", subscriptionTier: "Muse Code Max Usage" },
    })).toEqual({
      plan: "Muse Code Max Usage",
      message: "Muse authentication failed. Reconnect your Meta account.",
    });

    expect(await getMuseUsage({
      id: "muse-apikey",
      apiKey: "LLM|payg",
      providerSpecificData: {},
    })).toEqual({
      plan: "Muse API Key",
      message: "Pay-as-you-go Muse API key has no subscription quota endpoint. Check usage at https://dev.meta.ai.",
    });
  });
});
