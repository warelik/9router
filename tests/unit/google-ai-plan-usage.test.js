import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: mocks.proxyAwareFetch,
}));

const { getGoogleAiPlanUsage } = await import("../../open-sse/services/usage/google-ai-plan.js");
const { parseQuotaData, getQuotaAvailability } = await import(
  "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js"
);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("getGoogleAiPlanUsage", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads account-level remainingPercentage and per-model usage contribution", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      remainingPercentage: 70.6,
      resetTime: "2027-01-01T08:00:00Z",
      modelUsages: [
        { modelId: "gemini-3.5-flash-lite" },
        { modelId: "gemini-4-carbon", usedPercentage: 81.1 },
        { modelId: "gemini-4-neon", usedPercentage: 11.1 },
        { modelId: "gemini-helium", usedPercentage: 7.8 },
      ],
    }));

    const result = await getGoogleAiPlanUsage("ya29.test");

    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(mocks.proxyAwareFetch).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Accept: "application/json",
          Authorization: "Bearer ya29.test",
          "User-Agent": "opencode/2.5.1",
        }),
      }),
      null,
    );
    expect(result.plan).toBe("Google AI Ultra");
    expect(result.quotas.allowance).toEqual({
      name: "Plan Allowance",
      used: 29.4,
      total: 100,
      remaining: 70.6,
      remainingPercentage: 70.6,
      resetAt: "2027-01-01T08:00:00.000Z",
      unlimited: false,
    });
    expect(result.quotas["gemini-3.5-flash-lite"]).toBeUndefined();
    expect(result.quotas["gemini-4-carbon"]).toMatchObject({
      name: "Gemini 4 Carbon",
      used: 23.8,
      total: 100,
      remaining: 76.2,
    });
    expect(result.quotas["gemini-4-neon"]).toMatchObject({
      name: "Gemini 4 Neon",
      used: 3.3,
      total: 100,
      remaining: 96.7,
    });
    expect(result.quotas["gemini-helium"]).toMatchObject({
      name: "gemini-helium",
      used: 2.3,
      total: 100,
      remaining: 97.7,
    });

    const parsed = parseQuotaData("google-ai-plan", result);
    expect(parsed[0].name).toBe("Plan Allowance");
    expect(getQuotaAvailability(parsed)).toBe("available");
  });

  it("does not mark a 100%-remaining account depleted when modelUsages share is 100%", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      remainingPercentage: 100,
      resetTime: "2027-01-01T08:00:00Z",
      modelUsages: [{ modelId: "gemini-3.5-flash-lite", usedPercentage: 100 }],
    }));

    const result = await getGoogleAiPlanUsage("ya29.test");
    expect(result.quotas.allowance).toMatchObject({ used: 0, remaining: 100 });
    expect(result.quotas["gemini-3.5-flash-lite"]).toMatchObject({ used: 0, remaining: 100 });
    expect(getQuotaAvailability(parseQuotaData("google-ai-plan", result))).toBe("available");
  });

  it("treats proto3-omitted remainingPercentage with resetTime as 0% left", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      resetTime: "2027-01-01T08:00:00Z",
    }));

    const result = await getGoogleAiPlanUsage("ya29.test");
    expect(result.quotas.allowance).toMatchObject({
      used: 100,
      total: 100,
      remaining: 0,
      remainingPercentage: 0,
      resetAt: "2027-01-01T08:00:00.000Z",
    });
    expect(getQuotaAvailability(parseQuotaData("google-ai-plan", result))).toBe("depleted");
  });

  it("falls back to legacy per-model quotaItems when account endpoint returns empty object", async () => {
    mocks.proxyAwareFetch
      .mockResolvedValueOnce(jsonResponse({}))
      .mockImplementation(async (url) => {
        if (url.includes("/gemini-4-carbon:getUsagePerUserQuota")) {
          return jsonResponse({
            quotaItems: [{ type: "tokens", resetTime: "2027-01-01T08:00:00Z", remainingPercentage: 55.5 }],
          });
        }
        return jsonResponse({});
      });

    const result = await getGoogleAiPlanUsage("ya29.test");
    expect(result.quotas["gemini-4-carbon"]).toMatchObject({
      name: "Gemini 4 Carbon",
      used: 44.5,
      remaining: 55.5,
      remainingPercentage: 55.5,
    });
  });

  it("falls back to legacy per-model endpoint on 404", async () => {
    mocks.proxyAwareFetch
      .mockResolvedValueOnce(jsonResponse({ error: { code: 404 } }, 404))
      .mockResolvedValue(jsonResponse({}));

    const result = await getGoogleAiPlanUsage("ya29.test");
    expect(result).toEqual({
      plan: "Google AI Ultra",
      message: "Google AI Ultra returned no quota data.",
    });
  });

  it("reports 401 and 403 cleanly", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({}, 401));
    expect(await getGoogleAiPlanUsage("expired")).toEqual({
      plan: "Google AI Ultra",
      message: "Google AI Ultra authentication failed. Reconnect the account.",
    });

    mocks.proxyAwareFetch.mockResolvedValueOnce(jsonResponse({}, 403));
    expect(await getGoogleAiPlanUsage("ineligible")).toEqual({
      plan: "Google AI Ultra",
      message: "This Google account doesn't have an eligible Google AI Ultra plan.",
    });
  });
});
