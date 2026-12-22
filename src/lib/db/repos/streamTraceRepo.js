import { sanitizeStreamTrace } from "open-sse/utils/streamTrace.js";
import { getAdapter } from "../driver.js";

const SCOPE = "streamTrace";
const RETAIN_MS = 24 * 60 * 60 * 1000;
const MAX_RECORDS = 4096;
const timestamp = ms => String(Math.max(0, ms)).padStart(16, "0");

export function streamTraceEnabled() {
  return process.env.ENABLE_REQUEST_LOGS?.toLowerCase() === "true";
}

export async function saveStreamTrace(record, { now = Date.now(), loadAdapter = getAdapter } = {}) {
  if (!streamTraceEnabled()) return;
  try {
    const safe = sanitizeStreamTrace(record);
    if (!safe) return;
    const db = await loadAdapter();
    db.transaction(() => {
      db.run("INSERT OR REPLACE INTO kv(scope, key, value) VALUES(?, ?, ?)",
        [SCOPE, `${timestamp(now)}-${safe.attemptId}`, JSON.stringify(safe)]);
      db.run("DELETE FROM kv WHERE scope = ? AND key < ?", [SCOPE, timestamp(now - RETAIN_MS)]);
      db.run("DELETE FROM kv WHERE scope = ? AND key <= (SELECT key FROM kv WHERE scope = ? ORDER BY key DESC LIMIT 1 OFFSET ?)",
        [SCOPE, SCOPE, MAX_RECORDS]);
    });
  } catch {
    // Observability must not affect the stream or accounting.
  }
}
