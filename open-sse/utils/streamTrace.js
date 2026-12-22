import { createHash, randomUUID } from "node:crypto";
import { RESPONSES_EVENT } from "../translator/schema/streamEvents.js";

const TRACE_ID = /^[a-f0-9]{32}\.[1-9][0-9]{0,5}$/;
const ATTEMPT_ID = /^[a-f0-9]{32}$/;
const FINGERPRINT = /^[a-f0-9]{16}$/;
const EVENTS = new Set([...Object.values(RESPONSES_EVENT), "other"]);
const CAUSES = new Set([
  "response_failed", "response_incomplete", "response_completed", "upstream_eof",
  "client_signal", "downstream_cancel", "read_timeout", "upstream_disconnect",
  "network", "timeout", "upstream_http", "unknown",
]);
const ROUTES = new Set(["relay", "proxy", "default", "warp"]);
const id = () => randomUUID().replaceAll("-", "");
const hash = value => typeof value === "string" && value ? createHash("sha256").update(value).digest("hex").slice(0, 16) : undefined;
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export const OPERA_TRACE_HEADER = "x-opera-trace";
export const normalizeTraceId = value => typeof value === "string" && TRACE_ID.test(value) ? value : `${id()}.1`;

export function sanitizeStreamTrace(record) {
  if (typeof record?.traceId !== "string" || !TRACE_ID.test(record.traceId) ||
      typeof record.attemptId !== "string" || !ATTEMPT_ID.test(record.attemptId)) return null;
  const fingerprint = value => typeof value === "string" && FINGERPRINT.test(value) ? value : undefined;
  return {
    traceId: record.traceId,
    attemptId: record.attemptId,
    accountFingerprint: fingerprint(record.accountFingerprint),
    providerRequestFingerprint: fingerprint(record.providerRequestFingerprint),
    transport: ROUTES.has(record.transport) ? record.transport : "default",
    primaryCause: record.primaryCause === "connect_failed" ? record.primaryCause : undefined,
    headersMs: number(record.headersMs),
    firstEventMs: number(record.firstEventMs),
    lastEventMs: number(record.lastEventMs),
    totalMs: number(record.totalMs),
    lastEvent: EVENTS.has(record.lastEvent) ? record.lastEvent : undefined,
    upstreamStatus: number(record.upstreamStatus),
    status: number(record.status),
    cause: CAUSES.has(record.cause) ? record.cause : "unknown",
    missingTerminal: record.missingTerminal === true,
    downstreamEnqueued: record.downstreamEnqueued === true,
    usage: record.usage ? {
      inputTokens: number(record.usage.inputTokens),
      outputTokens: number(record.usage.outputTokens),
      totalTokens: number(record.usage.totalTokens),
      cachedTokens: number(record.usage.cachedTokens),
      reasoningTokens: number(record.usage.reasoningTokens),
    } : undefined,
  };
}

export function createStreamTrace({ traceId, requestStartTime = Date.now(), connectionId, proxyOptions, save }) {
  if (typeof save !== "function") return null;
  const elapsed = () => Math.max(0, Date.now() - requestStartTime);
  let finished = false;
  let committed = false;
  const record = {
    traceId: normalizeTraceId(traceId),
    attemptId: id(),
    accountFingerprint: hash(connectionId),
    transport: proxyOptions?.vercelRelayUrl ? "relay" :
      proxyOptions?.connectionProxyEnabled && proxyOptions?.connectionProxyUrl ? "proxy" : "default",
  };
  const commit = () => {
    if (!finished || committed) return;
    committed = true;
    Promise.resolve().then(() => save(sanitizeStreamTrace(record))).catch(() => {});
  };
  return {
    route(route) {
      if (finished || !ROUTES.has(route)) return;
      record.transport = route;
      if (route === "warp") record.primaryCause = "connect_failed";
    },
    headers(response) {
      record.headersMs ??= elapsed();
      record.upstreamStatus = response.status;
      record.providerRequestFingerprint = hash(response.headers.get("x-request-id") || response.headers.get("request-id"));
    },
    event(name) {
      if (finished) return;
      record.lastEventMs = elapsed();
      record.firstEventMs ??= record.lastEventMs;
      record.lastEvent = EVENTS.has(name) ? name : "other";
    },
    enqueued() {
      record.downstreamEnqueued = true;
      commit();
    },
    finish({ status, cause, missingTerminal = false, usage, defer = false }) {
      if (finished) return;
      finished = true;
      Object.assign(record, { status, cause, missingTerminal, totalMs: elapsed() });
      if (usage && typeof usage === "object") {
        record.usage = {
          inputTokens: usage.input_tokens ?? usage.prompt_tokens,
          outputTokens: usage.output_tokens ?? usage.completion_tokens,
          totalTokens: usage.total_tokens,
          cachedTokens: usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens,
          reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens,
        };
      }
      if (!defer || record.downstreamEnqueued) commit();
    },
    commit,
  };
}
