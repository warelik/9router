/**
 * Google AI Ultra plan usage — one monthly allowance shared by every plan model.
 *
 *   GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota
 *   Auth: Bearer <accessToken> (per-user quota scope)
 *
 * Response: { remainingPercentage, resetTime, modelUsages: [{ modelId, usedPercentage }] }.
 * Proto3 JSON omits 0 values, so a missing remainingPercentage with resetTime/modelUsages
 * means 0% left, and a missing modelUsages[].usedPercentage means 0% share of consumed usage.
 * Falls back to legacy per-model GET .../v1alpha/models/{model}:getUsagePerUserQuota
 * ({ quotaItems: [{ type, resetTime, remainingPercentage }] }) when the account endpoint
 * returns 404 or an empty body.
 */

import { getModelsByProviderId } from "../../config/providerModels.js";
import { GOOGLE_AI_PLAN_USER_AGENT } from "../../providers/registry/google-ai-plan.js";
import { fetchWithTimeout, parseResetTime, toFiniteNumber, U } from "./shared.js";

const PROVIDER = "google-ai-plan";
const PLAN = "Google AI Ultra";
const DEFAULT_QUOTA_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";
const QUOTA_METHOD = ":getUsagePerUserQuota";
const REQUEST_TIMEOUT_MS = 10000;
// Percent-based rows, matching the Gemini/Antigravity normalized base
const TOTAL = 100;

function round1(value) {
  return Math.round(value * 10) / 10;
}

function clampPercent(value) {
  return Math.max(0, Math.min(100, toFiniteNumber(value, 0)));
}

function hasAccountQuotaPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  return body.remainingPercentage !== undefined
    || typeof body.resetTime === "string"
    || Array.isArray(body.modelUsages);
}

/** Build allowance + per-model contribution rows from the account-level response. */
function accountQuotaRows(body, models) {
  const remaining = round1(clampPercent(body.remainingPercentage));
  const totalUsed = round1(TOTAL - remaining);
  const resetAt = parseResetTime(body.resetTime);
  const modelNames = new Map(models.map((m) => [m.id, m.name]));

  const rows = [
    [
      "allowance",
      {
        name: "Plan Allowance",
        used: totalUsed,
        total: TOTAL,
        remaining,
        remainingPercentage: remaining,
        resetAt,
        unlimited: false,
      },
    ],
  ];

  const usages = Array.isArray(body.modelUsages) ? body.modelUsages : [];
  for (const entry of usages) {
    if (!entry || typeof entry !== "object" || typeof entry.modelId !== "string" || !entry.modelId) continue;
    const share = clampPercent(entry.usedPercentage);
    if (share <= 0) continue;
    const modelUsed = round1((totalUsed * share) / 100);
    const modelRemaining = round1(Math.max(0, TOTAL - modelUsed));
    rows.push([
      entry.modelId,
      {
        name: modelNames.get(entry.modelId) || entry.modelId,
        used: modelUsed,
        total: TOTAL,
        remaining: modelRemaining,
        remainingPercentage: modelRemaining,
        resetAt,
        unlimited: false,
      },
    ]);
  }

  return rows;
}

/** One quota row per quotaItems entry; non-token buckets keep their type in the key. */
function quotaRows(model, body) {
  const items = Array.isArray(body?.quotaItems) ? body.quotaItems : [];
  return items
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const remaining = round1(clampPercent(item.remainingPercentage));
      const type = typeof item.type === "string" ? item.type.toLowerCase() : "";
      const named = type && type !== "tokens";
      return [
        named ? `${model.id}:${type}` : model.id,
        {
          name: named ? `${model.name} (${type})` : model.name,
          used: round1(TOTAL - remaining),
          total: TOTAL,
          remaining,
          remainingPercentage: remaining,
          resetAt: parseResetTime(item.resetTime),
          unlimited: false,
        },
      ];
    });
}

function authErrorResult(status) {
  if (status === 401) {
    return { plan: PLAN, message: "Google AI Ultra authentication failed. Reconnect the account." };
  }
  if (status === 403) {
    return { plan: PLAN, message: "This Google account doesn't have an eligible Google AI Ultra plan." };
  }
  return null;
}

export async function getGoogleAiPlanUsage(accessToken, proxyOptions = null) {
  if (!accessToken) {
    return { plan: PLAN, message: "Google AI Ultra access token not available." };
  }

  const usageConfig = U(PROVIDER);
  const quotaUrl = usageConfig.quotaUrl || DEFAULT_QUOTA_URL;
  const quotaBaseUrl = usageConfig.quotaBaseUrl;
  const models = getModelsByProviderId(PROVIDER);
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": GOOGLE_AI_PLAN_USER_AGENT,
  };

  let accountStatus = 0;
  try {
    const response = await fetchWithTimeout(
      quotaUrl,
      { method: "GET", headers },
      REQUEST_TIMEOUT_MS,
      proxyOptions,
    );
    if (response.ok) {
      const body = await response.json().catch(() => null);
      if (hasAccountQuotaPayload(body)) {
        return { plan: PLAN, quotas: Object.fromEntries(accountQuotaRows(body, models)) };
      }
    } else {
      accountStatus = response.status;
      const authErr = authErrorResult(accountStatus);
      if (authErr) return authErr;
    }
  } catch {
    // Fall through to legacy per-model probe on transport error
  }

  // Only fall back to legacy per-model endpoint on empty 200, 404, or transport failure
  if (accountStatus !== 0 && accountStatus !== 404) {
    return { plan: PLAN, message: `Google AI Ultra quota error (${accountStatus}).` };
  }
  if (!quotaBaseUrl || models.length === 0) {
    return { plan: PLAN, message: "Google AI Ultra returned no quota data." };
  }

  const results = await Promise.all(
    models.map(async (model) => {
      try {
        const response = await fetchWithTimeout(
          `${quotaBaseUrl}/${encodeURIComponent(model.id)}${QUOTA_METHOD}`,
          { method: "GET", headers },
          REQUEST_TIMEOUT_MS,
          proxyOptions,
        );
        if (!response.ok) return { status: response.status, rows: [] };
        const body = await response.json().catch(() => null);
        return { status: 0, rows: quotaRows(model, body) };
      } catch {
        return { status: 0, rows: [] };
      }
    }),
  );

  const rows = results.flatMap((result) => result.rows);
  if (rows.length > 0) {
    return { plan: PLAN, quotas: Object.fromEntries(rows) };
  }

  if (results.some((result) => result.status === 401)) {
    return authErrorResult(401);
  }
  const failed = results.find((result) => result.status !== 0);
  if (failed?.status === 403) {
    return authErrorResult(403);
  }
  return {
    plan: PLAN,
    message: failed
      ? `Google AI Ultra quota error (${failed.status}).`
      : "Google AI Ultra returned no quota data.",
  };
}
