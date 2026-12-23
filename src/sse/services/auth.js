import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, getModelLockKey, getModelLockUntil, MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { ACCOUNT_WAITABLE_STATUSES, MAX_RATE_LIMIT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";
import { ACCOUNT_START_LIMIT_PER_MIN } from "open-sse/config/runtimeConfig.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota } from "./antigravityQuota.js";
import { recoverCodexRateLimitLocks } from "./codexQuotaRecovery.js";
import { recoverClaudeRateLimitLocks, isClaudeUsageAvailable } from "./claudeQuotaRecovery.js";
import { CODEX_LOCK_STATUS_PREFIX, CODEX_ROUTE_LOCK_PREFIX, getCodexRouteLocks, hasNonQuotaLock, hasQuotaLimitLock, isCodexAccessBlocked, isCodexRouteError } from "./codexReauth.js";
import * as log from "../utils/logger.js";

// Providers whose usage endpoint can prove an upstream rate limit was reset early.
const RATE_LIMIT_RECOVERY = {
  codex: recoverCodexRateLimitLocks,
  claude: recoverClaudeRateLimitLocks,
};

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

// Per-account request-start pacing: rolling 60s window of selection timestamps.
// An account whose window is full is skipped during selection until its oldest
// start expires, so bursts spread across accounts instead of concentrating on
// the first one until the provider rate-limits it. In-memory only (like the
// Antigravity quota cache); timestamps need no release bookkeeping.
const ACCOUNT_START_WINDOW_MS = 60 * 1000;
const accountStartLog = new Map(); // connectionId -> number[] (ascending ms)

function pruneAccountStarts(connectionId, now) {
  const starts = accountStartLog.get(connectionId);
  if (!starts) return [];
  while (starts.length > 0 && now - starts[0] >= ACCOUNT_START_WINDOW_MS) starts.shift();
  if (starts.length === 0) accountStartLog.delete(connectionId);
  return starts;
}

// Ms timestamp when a start slot frees for this account, or 0 if not saturated.
function accountStartSaturatedUntil(connectionId, now) {
  if (!ACCOUNT_START_LIMIT_PER_MIN) return 0;
  const starts = pruneAccountStarts(connectionId, now);
  return starts.length >= ACCOUNT_START_LIMIT_PER_MIN ? starts[0] + ACCOUNT_START_WINDOW_MS : 0;
}

function recordAccountStart(connectionId, now) {
  const starts = pruneAccountStarts(connectionId, now);
  starts.push(now);
  accountStartLog.set(connectionId, starts);
}

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 * @param {object} options - Optional connection selection constraints
 * @param {string} [options.authType] - Require connections of the given authentication type
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const credentials = await selectProviderCredentials(provider, excludeConnectionIds, model, options);
  const providerId = resolveProviderId(provider);
  const recoverRateLimitLocks = RATE_LIMIT_RECOVERY[providerId];
  if (!recoverRateLimitLocks) return credentials;

  // A Codex or Claude usage limit can be reset outside 9router (for example a
  // reset credit/grant consumed in the vendor app). The model lock only stores
  // the old reset deadline, so ask the live usage endpoint whether it still holds.
  // While another account serves the request, probe the locked ones in the
  // background (throttled per connection) so a reset is picked up without delay.
  if (!credentials?.allRateLimited) {
    recoverRateLimitLocks(providerId, model);
    return credentials;
  }

  // Every account is locked: wait for the probe, then select again.
  if (providerId === "codex" && credentials.skipQuotaRecovery) return credentials;
  const probeOptions = providerId === "codex" && (Number.isFinite(options?.probeDeadlineAt) || options?.signal)
    ? { deadlineAt: options.probeDeadlineAt, signal: options.signal }
    : undefined;
  const recovered = probeOptions
    ? await recoverRateLimitLocks(providerId, model, probeOptions)
    : await recoverRateLimitLocks(providerId, model);
  if (!recovered) return credentials;
  return selectProviderCredentials(provider, excludeConnectionIds, model, options);
}

async function selectProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  const requiredAuthType = options?.authType;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    const activeConnections = await getProviderConnections({ provider: providerId, isActive: true });
    const connections = requiredAuthType
      ? activeConnections.filter((connection) => connection.authType === requiredAuthType)
      : activeConnections;
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;
    const isAzureDeployment = providerId === "azure" && model;
    const azurePoolOwnsModel = isAzureDeployment && connections.some((conn) =>
      getAzureDeploymentPool(conn.providerSpecificData).includes(model));

    // Filter out model-locked, excluded, start-saturated, and Antigravity quota-exhausted connections.
    const selectionNow = Date.now();
    const modelEnabled = c => {
      const enabled = c.providerSpecificData?.enabledModels;
      return providerId !== "codex" || !Array.isArray(enabled) || !enabled.length || !requestedModel || enabled.includes(requestedModel);
    };
    const routingConnections = providerId === "codex"
      ? connections.filter(c => !isCodexAccessBlocked(c, selectionNow))
      : connections;
    const availableConnections = routingConnections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      if (isAzureDeployment) {
        const data = c.providerSpecificData;
        if (data?.deploymentMode === "pool" && !getAzureDeploymentPool(data).includes(model)) return false;
        if (data?.deploymentMode !== "pool" && azurePoolOwnsModel && data?.deployment !== model) return false;
      }
      if (accountStartSaturatedUntil(c.id, selectionNow)) return false;
      if (!modelEnabled(c)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const connQuotas = antigravityQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      if (routingConnections.length === 0) return options?.reportReauth ? { codexReauthRequired: true } : null;
      if (providerId === "codex") {
        let earliest = null;
        let permanent = null;
        let recoverable = false;
        const modelLock = getModelLockKey(model);
        for (const c of routingConnections) {
          if (!modelEnabled(c)) continue;
          const lockUntil = getModelLockUntil(c, model);
          if (lockUntil > selectionNow && hasQuotaLimitLock(c, model, selectionNow) && !hasNonQuotaLock(c, selectionNow)) recoverable = true;
          const routeLocks = getCodexRouteLocks(c, selectionNow);
          const locks = [...new Set([modelLock, MODEL_LOCK_ALL])]
            .map(key => ({ until: Date.parse(c[key]), status: routeLocks.includes(key) ? 429 : c[CODEX_LOCK_STATUS_PREFIX + key] ?? c.errorCode }))
            .filter(lock => lock.until > selectionNow);
          const permanentLock = locks.find(lock => lock.status && !ACCOUNT_WAITABLE_STATUSES.has(Number(lock.status)));
          const status = permanentLock?.status ?? locks.find(lock => lock.until === lockUntil)?.status ?? null;
          const waitable = !permanentLock;
          if (excludeSet.has(c.id) && !(lockUntil > selectionNow && status && waitable)) continue;
          const until = Math.max(lockUntil, accountStartSaturatedUntil(c.id, selectionNow) || 0);
          if (!(until > selectionNow)) continue;
          const candidate = { c, until, status };
          if (waitable && (!earliest || until < earliest.until)) earliest = candidate;
          if (!waitable && (!permanent || until < permanent.until)) permanent = candidate;
        }
        const candidate = earliest || permanent;
        if (!candidate) return null;
        const retryAfter = new Date(candidate.until).toISOString();
        return {
          allRateLimited: true, retryAfter, retryAfterHuman: formatRetryAfter(retryAfter),
          lastError: candidate.status && Number(candidate.status) === Number(candidate.c.errorCode) ? candidate.c.lastError || null : null,
          lastErrorCode: candidate.status,
          ...(!recoverable && { skipQuotaRecovery: true }),
        };
      }
      const lockedConns = routingConnections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean);
      // Start-saturated accounts also free up with time; their slot expiry is
      // a valid retryAfter for the allRateLimited contract (callers may wait).
      for (const c of routingConnections) {
        const saturatedUntil = accountStartSaturatedUntil(c.id, selectionNow);
        if (saturatedUntil) expiries.push(new Date(saturatedUntil).toISOString());
      }
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const connQuotas = antigravityQuotaCache.get(c.id);
          const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    // Count this selection as a request start for pacing (still under the
    // selection mutex, so concurrent selections observe the updated window).
    recordAccountStart(connection.id, Date.now());

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      ...(providerId === "codex" && {
        codexReauthRequired: connection.codexReauthRequired === true,
        codexAccessRejected: connection.codexAccessRejected === true,
      }),
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
        ...(providerId === "muse" && { museCloudflareRelay: resolvedProxy.source === "cloudflare" }),
      },
      connectionId: connection.id,
      // Eligible accounts left for this request. Executors use it to tell whether an
      // in-stream overload can still fail over to another account.
      availableAccountCount: availableConnections.length,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;
  const providerId = resolveProviderId(provider || conn?.provider);
  const now = Date.now();

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - Date.now();
    newBackoffLevel = 0;
  } else if (Number.isFinite(resetsAtMs) && resetsAtMs > now && resetsAtMs <= 8.64e15) {
    shouldFallback = true;
    // Antigravity quota API and Anthropic's unified 5h/7d windows provide an
    // exact reset. Do not truncate those to the generic 30-minute cap.
    cooldownMs = providerId === "antigravity" || providerId === "claude" || providerId === "codex"
      ? resetsAtMs - now
      : Math.min(resetsAtMs - now, MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel, providerId));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";
  const lockUpdate = buildModelLockUpdate(githubResetAtMs ? null : model, cooldownMs, now);
  const lockKey = Object.keys(lockUpdate)[0];

  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    ...(providerId === "codex" && { [CODEX_LOCK_STATUS_PREFIX + lockKey]: status }),
    ...(providerId === "codex" && status === 429 && {
      [CODEX_ROUTE_LOCK_PREFIX + lockKey]: isCodexRouteError(errorText) ? lockUpdate[lockKey] : null,
    }),
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  });

  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const isCodex = conn.provider === "codex";
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (!isCodex && model && (k === `modelLock_${model}` || k === MODEL_LOCK_ALL)) return true;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0
    });
  }

  if (Object.keys(clearObj).length) {
    await updateProviderConnection(connectionId, clearObj, ...(isCodex ? [null, conn] : []));
  }
}

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available again
 * (reset or quota bought outside 9router). Other errors (401/403/5xx) are left alone.
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when the account was unlocked
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt, expectedHealth = null) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const isCodex = conn.provider === "codex";
  if (isCodex && hasNonQuotaLock(conn, now)) return false;
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k));
    if (released.length === 0) return false;
  } else {
    // Locks already expired but the 429 status stayed: clear it only when usage proves capacity.
    if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL)) return false;
    released = [];
  }

  // Clear the released locks plus any expired ones.
  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  const saved = await updateProviderConnection(conn.id, update, ...(isCodex ? [null, expectedHealth || conn] : []));
  if (isCodex && !saved) return false;
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
