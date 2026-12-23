/**
 * Recover Codex model locks invalidated by a usage reset outside 9router.
 *
 * A Codex usage_limit_reached response carries resets_at, and the local model
 * lock keeps that deadline. A reset credit consumed in the Codex app (or any
 * other out-of-band reset) frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited, ask the usage endpoint whether the limit is still in
 * force and clear the stale lock when it is not.
 */

import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { isModelLockActive, buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import { getCodexUsage } from "open-sse/services/usage.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import { hasNonQuotaLock, hasQuotaLimitLock, isCodexAccessBlocked } from "./codexReauth.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 3 min instead of adding one GET per request.
const PROBE_TTL_MS = 180_000;
const MAX_PROBE_TIMEOUT_MS = 10_000;
const probeTimes = new Map();

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: config.strictProxy === true,
  };
}

async function probeConnection(conn, probeSignal = null) {
  let connection = conn;
  try {
    if (probeSignal?.aborted) {
      probeTimes.delete(conn.id);
      return false;
    }
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `codex | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (probeSignal?.aborted) {
      probeTimes.delete(conn.id);
      return false;
    }
    if (!connection.accessToken || isCodexAccessBlocked(connection) || hasNonQuotaLock(connection)) return false;

    const usage = probeSignal
      ? await getCodexUsage(connection.accessToken, proxyOptions, { signal: probeSignal })
      : await getCodexUsage(connection.accessToken, proxyOptions);
    // A non-OK usage response carries a message, not limitReached. Treat any
    // answer other than an explicit "not limited" as a reason to keep the lock.
    if (usage?.limitReached !== false) return false;

    const updated = await updateProviderConnection(connection.id, {
      testStatus: "active",
      ...buildClearModelLocksUpdate(connection),
    }, null, conn);
    if (!updated) return false;
    log.info("AUTH", `codex | upstream usage reset detected, cleared locks for ${connection.id?.slice(0, 8)}`);
    return true;
  } catch (error) {
    if (probeSignal?.aborted) probeTimes.delete(conn.id);
    log.debug("AUTH", `codex | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked Codex connections and clear locks the upstream has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null} model - requested model
 * @param {object} [options] - Optional { deadlineAt, signal } bounds for synchronous probes
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverCodexRateLimitLocks(providerId, model, options = {}) {
  if (providerId !== "codex") return false;

  try {
    const { deadlineAt, signal } = options || {};
    if (signal?.aborted) return false;
    const now = Date.now();
    let timeoutMs = MAX_PROBE_TIMEOUT_MS;
    if (Number.isFinite(deadlineAt)) {
      const remainingMs = deadlineAt - now;
      if (remainingMs <= 0) return false;
      timeoutMs = Math.min(MAX_PROBE_TIMEOUT_MS, remainingMs);
    }

    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      !isCodexAccessBlocked(conn, now) && !hasNonQuotaLock(conn, now) &&
      isModelLockActive(conn, model) && hasQuotaLimitLock(conn, model, now)
    );
    if (locked.length === 0) return false;

    const eligible = [];
    for (const conn of locked) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      // Claim the slot before awaiting so concurrent requests share one probe.
      probeTimes.set(conn.id, now);
      eligible.push(conn);
    }
    if (eligible.length === 0) return false;

    const bounded = Number.isFinite(deadlineAt) || Boolean(signal);
    if (!bounded) {
      const results = await Promise.all(eligible.map((conn) => probeConnection(conn, null)));
      return results.some(Boolean);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort(signal.reason);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const results = await Promise.all(eligible.map((conn) => probeConnection(conn, controller.signal)));
      return results.some(Boolean);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery failed: ${error.message}`);
    return false;
  }
}
