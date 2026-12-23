/**
 * Muse (Meta Model API) subscription usage handler.
 *
 * Meta exposes no dedicated /v1/usage endpoint and no x-ratelimit-* headers.
 * Subscription usage arrives via two channels:
 *   1. Passive SSE frames on /v1/responses streams (`event: response.subscription_usage`)
 *      recorded by recordMuseSubscriptionUsage() in open-sse/utils/stream.js.
 *   2. Active key-mint read (`POST https://api.meta.ai/muse-code/key` with
 *      `Authorization: Bearer <oauthAccessToken>`, `x-api-version: 1.0.0`,
 *      body `{"onboard":false}`), which returns `MintedKey.subs_usage` without
 *      rotating `api_key`. Rate-limited aggressively — cached per account.
 */

import { fetchWithTimeout, parseResetTime, toFiniteNumber, U } from "./shared.js";

const PROVIDER = "muse";
const DEFAULT_KEY_URL = "https://api.meta.ai/muse-code/key";
const API_VERSION = "1.0.0";
const REQUEST_TIMEOUT_MS = 10000;
const MUSE_USAGE_CACHE_TTL_MS = 60_000;
const MUSE_429_COOLDOWN_MS = 180_000;
const MAX_ENTRIES = 256;
const TOTAL = 100;

const passiveCache = new Map(); // cacheKey -> { subscription, observedAt, tierName }
const activeCache = new Map(); // cacheKey -> { result, expiresAt }
const cooldowns = new Map(); // cacheKey -> retryAfterMs
const inFlight = new Map(); // cacheKey -> Promise<result>

function clampPercent(value) {
  return Math.max(0, Math.min(100, toFiniteNumber(value, 0)));
}

function setBounded(map, key, value) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_ENTRIES) {
    map.delete(map.keys().next().value);
  }
}

function cacheKeyFor(connection) {
  if (!connection) return null;
  return connection.id || connection.connectionId || connection.providerSpecificData?.oauthAccessToken || null;
}

function windowLabel(durationMins) {
  const mins = Number(durationMins);
  if (!Number.isFinite(mins) || mins <= 0 || mins === 300) return "5h";
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function buildQuotaRow(name, usedPercent, resetsAt, emptyMessage = null) {
  const used = clampPercent(usedPercent);
  const remaining = Math.max(0, TOTAL - used);
  return {
    name,
    used,
    total: TOTAL,
    remaining,
    remainingPercentage: remaining,
    resetAt: parseResetTime(resetsAt),
    ...(emptyMessage ? { emptyMessage } : {}),
    unlimited: false,
  };
}

function buildUsageFromSubscription(subscription, tierName) {
  if (!subscription || typeof subscription !== "object") return null;
  const quotas = {};
  const hasWindow = subscription.window && typeof subscription.window === "object"
    && Number.isFinite(Number(subscription.window.used_percent));
  const hasWeekly = subscription.weekly && typeof subscription.weekly === "object"
    && Number.isFinite(Number(subscription.weekly.used_percent));

  if (hasWindow) {
    const label = windowLabel(subscription.window.window_duration_mins);
    quotas[`session (${label})`] = buildQuotaRow(
      `Session (${label})`,
      subscription.window.used_percent,
      subscription.window.resets_at,
    );
  }
  if (hasWeekly) {
    quotas["weekly (7d)"] = buildQuotaRow(
      "Weekly (7d)",
      subscription.weekly.used_percent,
      subscription.weekly.resets_at,
    );
  }
  if (Object.keys(quotas).length === 0) return null;
  return {
    plan: tierName || "Muse Code",
    quotas,
  };
}

function buildEmptyActiveUsage(tierName) {
  return {
    plan: tierName || "Muse Code",
    quotas: {
      "session (5h)": buildQuotaRow("Session (5h)", 0, null, "No active window"),
      "weekly (7d)": buildQuotaRow("Weekly (7d)", 0, null, "No active window"),
    },
  };
}

function normalizeSubscription(subscription) {
  if (!subscription || typeof subscription !== "object" || Array.isArray(subscription)) return null;
  const normalized = {};
  if (subscription.window && typeof subscription.window === "object" && Number.isFinite(Number(subscription.window.used_percent))) {
    normalized.window = {
      used_percent: clampPercent(subscription.window.used_percent),
      window_duration_mins: toFiniteNumber(subscription.window.window_duration_mins, 300),
      resets_at: subscription.window.resets_at ?? null,
    };
  }
  if (subscription.weekly && typeof subscription.weekly === "object" && Number.isFinite(Number(subscription.weekly.used_percent))) {
    normalized.weekly = {
      used_percent: clampPercent(subscription.weekly.used_percent),
      resets_at: subscription.weekly.resets_at ?? null,
    };
  }
  if (!normalized.window && !normalized.weekly) return null;
  if (typeof subscription.tier === "string") normalized.tier = subscription.tier;
  return normalized;
}

/**
 * Record a subscription usage snapshot observed on a Muse SSE stream or key mint.
 */
export function recordMuseSubscriptionUsage(connectionId, subscription, meta = {}) {
  if (!connectionId) return false;
  const normalized = normalizeSubscription(subscription);
  if (!normalized) return false;
  const prev = passiveCache.get(connectionId);
  setBounded(passiveCache, connectionId, {
    subscription: normalized,
    observedAt: Date.now(),
    tierName: meta.tierName || prev?.tierName || null,
  });
  return true;
}

export function clearMuseUsageCacheForTests() {
  passiveCache.clear();
  activeCache.clear();
  cooldowns.clear();
  inFlight.clear();
}

function getLatestPassiveResult(cacheKey, fallbackTier) {
  if (!cacheKey) return null;
  const entry = passiveCache.get(cacheKey);
  if (!entry) return null;
  return buildUsageFromSubscription(entry.subscription, entry.tierName || fallbackTier);
}

async function fetchMuseUsageRaw(connection, proxyOptions, fallbackTier, cacheKey) {
  const oauthAccessToken = connection.providerSpecificData?.oauthAccessToken;
  const keyUrl = U(PROVIDER).keyUrl || DEFAULT_KEY_URL;

  const response = await fetchWithTimeout(
    keyUrl,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${oauthAccessToken}`,
        "Content-Type": "application/json",
        "x-api-version": API_VERSION,
      },
      body: JSON.stringify({ onboard: false }),
      redirect: "error",
    },
    REQUEST_TIMEOUT_MS,
    proxyOptions,
  );

  if (response.status === 429) {
    if (cacheKey) setBounded(cooldowns, cacheKey, Date.now() + MUSE_429_COOLDOWN_MS);
    const stale = activeCache.get(cacheKey)?.result || getLatestPassiveResult(cacheKey, fallbackTier);
    if (stale) return stale;
    return { plan: fallbackTier, message: "Muse quota refresh rate-limited. Try again shortly." };
  }

  if (response.status === 401 || response.status === 403) {
    return { plan: fallbackTier, message: "Muse authentication failed. Reconnect your Meta account." };
  }

  if (!response.ok) {
    const stale = activeCache.get(cacheKey)?.result || getLatestPassiveResult(cacheKey, fallbackTier);
    if (stale) return stale;
    return { plan: fallbackTier, message: `Muse quota error (${response.status}).` };
  }

  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload !== "object") {
    const stale = activeCache.get(cacheKey)?.result || getLatestPassiveResult(cacheKey, fallbackTier);
    if (stale) return stale;
    return { plan: fallbackTier, message: "Muse returned no quota data." };
  }

  const tierName = payload.subs_tier_name || fallbackTier;
  if (payload.is_subs_active === false) {
    return { plan: tierName, message: "Muse Code subscription is inactive." };
  }

  if (payload.subs_usage && typeof payload.subs_usage === "object") {
    const usage = buildUsageFromSubscription(payload.subs_usage, tierName);
    if (usage) {
      if (cacheKey) recordMuseSubscriptionUsage(cacheKey, payload.subs_usage, { tierName });
      return usage;
    }
  }

  if (payload.is_subs_active === true) {
    return getLatestPassiveResult(cacheKey, tierName) || buildEmptyActiveUsage(tierName);
  }

  return getLatestPassiveResult(cacheKey, tierName) || { plan: tierName, message: "Muse returned no quota data." };
}

export async function getMuseUsage(connection = {}, proxyOptions = null, options = {}) {
  const force = options?.force === true;
  const fallbackTier = connection.providerSpecificData?.subscriptionTier || "Muse Code";
  const oauthAccessToken = connection.providerSpecificData?.oauthAccessToken;
  const cacheKey = cacheKeyFor(connection);
  const now = Date.now();

  if (!oauthAccessToken) {
    return getLatestPassiveResult(cacheKey, fallbackTier) || {
      plan: "Muse API Key",
      message: "Pay-as-you-go Muse API key has no subscription quota endpoint. Check usage at https://dev.meta.ai.",
    };
  }

  if (!force && cacheKey) {
    const pending = inFlight.get(cacheKey);
    if (pending) return pending;

    const cached = activeCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.result;

    const passive = passiveCache.get(cacheKey);
    if (passive && now - passive.observedAt < MUSE_USAGE_CACHE_TTL_MS) {
      const result = buildUsageFromSubscription(passive.subscription, passive.tierName || fallbackTier);
      if (result) return result;
    }
  }

  const cooldownUntil = cacheKey ? cooldowns.get(cacheKey) : 0;
  if (cooldownUntil && now < cooldownUntil) {
    return (cacheKey && activeCache.get(cacheKey)?.result)
      || getLatestPassiveResult(cacheKey, fallbackTier)
      || { plan: fallbackTier, message: "Muse quota refresh rate-limited. Try again shortly." };
  }

  const promise = (async () => {
    try {
      const result = await fetchMuseUsageRaw(connection, proxyOptions, fallbackTier, cacheKey);
      if (cacheKey && result?.quotas) {
        setBounded(activeCache, cacheKey, {
          result,
          expiresAt: Date.now() + MUSE_USAGE_CACHE_TTL_MS,
        });
      }
      return result;
    } catch (error) {
      const stale = (cacheKey && activeCache.get(cacheKey)?.result) || getLatestPassiveResult(cacheKey, fallbackTier);
      if (stale) return stale;
      return { plan: fallbackTier, message: `Muse connected. Unable to fetch usage: ${error.message}` };
    } finally {
      if (cacheKey) inFlight.delete(cacheKey);
    }
  })();

  if (cacheKey) inFlight.set(cacheKey, promise);
  return promise;
}
