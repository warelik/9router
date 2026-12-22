import { MODEL_LOCK_PREFIX } from "open-sse/services/accountFallback.js";

export const CODEX_REAUTH_MESSAGE = "Codex connection requires sign-in again.";
export const CODEX_ROUTE_LOCK_PREFIX = "codexRouteUntil:";
export const CODEX_LOCK_STATUS_PREFIX = "codexLockStatus:";
export const isCodexRouteError = error => /route_rate_limit_exceeded/i.test(String(error));

export function getCodexRouteLocks(conn, now = Date.now()) {
  const keys = Object.keys(conn);
  const hasMarkers = keys.some(key => key.startsWith(CODEX_ROUTE_LOCK_PREFIX));
  const legacy = !conn.codexRouteLocksTracked && !hasMarkers && isCodexRouteError(conn.lastError);
  return keys.filter(key => key.startsWith(MODEL_LOCK_PREFIX) && Date.parse(conn[key]) > now &&
    (legacy || Date.parse(conn[CODEX_ROUTE_LOCK_PREFIX + key]) > now));
}

export function hasCodexRouteLock(conn, now = Date.now()) {
  return getCodexRouteLocks(conn, now).length > 0;
}

export function hasNonQuotaLock(conn, now = Date.now()) {
  return hasCodexRouteLock(conn, now) || Object.keys(conn).some(key =>
    key.startsWith(MODEL_LOCK_PREFIX) && Date.parse(conn[key]) > now &&
    Number(conn[CODEX_LOCK_STATUS_PREFIX + key] ?? conn.errorCode) !== 429);
}

export function isCodexAccessBlocked(credentials, now = Date.now()) {
  return credentials.codexReauthRequired === true && (
    credentials.codexAccessRejected === true ||
    !credentials.accessToken ||
    !(Date.parse(credentials.expiresAt || credentials.tokenExpiresAt) > now)
  );
}
