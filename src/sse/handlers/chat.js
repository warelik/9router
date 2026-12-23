import { createHash } from "node:crypto";
import "open-sse/index.js";
import { hasValidCliToken, isLocalRequest } from "@/dashboardGuard.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getProxyPools, getSettings } from "@/lib/localDb";
import { getCombos } from "@/lib/db/index.js";
import { saveStreamTrace, streamTraceEnabled } from "@/lib/db/repos/streamTraceRepo.js";
import { normalizeTraceId, OPERA_TRACE_HEADER } from "open-sse/utils/streamTrace.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { fetch as directFetch } from "undici";
import { approvedHeadroomUrl } from "@/lib/db/repos/settingsRepo.js";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities, nonWaitableAccount, requestScopedResponse, sleepAbortable } from "open-sse/services/combo.js";
import {
  augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy,
  createCapabilityRanker, CAPABILITY_TIER,
} from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS, ACCOUNT_WAIT_DEADLINE_MS, MUSE_WARP_PROXY } from "open-sse/config/runtimeConfig.js";
import { ACCOUNT_WAITABLE_STATUSES } from "open-sse/config/errorConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { CODEX_REAUTH_MESSAGE, isCodexAccessBlocked } from "../services/codexReauth.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { extractClientApiKey, getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";
import { getNativeGeminiResponseProjection } from "open-sse/utils/streamHelpers.js";

const ACCOUNT_WAIT_HEADER = "x-9router-account-wait-ms";

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

const GEMINI_ERROR_STATUS = Object.freeze({
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  408: "DEADLINE_EXCEEDED",
  409: "ABORTED",
  410: "FAILED_PRECONDITION",
  412: "FAILED_PRECONDITION",
  416: "OUT_OF_RANGE",
  429: "RESOURCE_EXHAUSTED",
  499: "CANCELLED",
  500: "INTERNAL",
  501: "UNIMPLEMENTED",
  502: "UNAVAILABLE",
  503: "UNAVAILABLE",
  504: "DEADLINE_EXCEEDED",
});

function isNativeGeminiRequest(options) {
  return options?.sourceFormatOverride === "gemini";
}

function nativeGeminiErrorResponse(status, message, extraHeaders = null) {
  const statusCode = Number.isInteger(status) && status >= 400 ? status : HTTP_STATUS.SERVER_ERROR;
  const headers = new Headers(extraHeaders || undefined);
  for (const name of ["content-encoding", "content-length", "transfer-encoding"]) headers.delete(name);
  headers.set("Content-Type", "application/json");
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(JSON.stringify({ error: {
    code: statusCode,
    status: GEMINI_ERROR_STATUS[statusCode] || (statusCode >= 500 ? "INTERNAL" : "INVALID_ARGUMENT"),
    message: typeof message === "string" && message ? message : `Request failed with HTTP ${statusCode}`,
  } }), { status: statusCode, headers });
}

function errorResponseForClient(status, message, options, extraHeaders = null) {
  return isNativeGeminiRequest(options)
    ? nativeGeminiErrorResponse(status, message, extraHeaders)
    : errorResponse(status, message, extraHeaders);
}

async function responseErrorForClient(response, options, fallbackMessage = "Request failed") {
  if (!isNativeGeminiRequest(options) || !response || response.status < 400) return response;
  let message = fallbackMessage;
  try {
    const body = await response.clone().json();
    if (typeof body?.error?.code === "number" && typeof body?.error?.status === "string") return response;
    if (typeof body?.error?.message === "string" && body.error.message) message = body.error.message;
  } catch { /* Keep the caller's bounded fallback message. */ }
  return nativeGeminiErrorResponse(response.status, message, response.headers);
}

function chatCoreErrorResponse(result, options) {
  if (!isNativeGeminiRequest(options) || result.nativeResponse === true) return result.response;
  return nativeGeminiErrorResponse(result.status, result.error, result.response?.headers);
}

const RECOGNIZED_THINKING_SUFFIXES = new Set([
  "none", "off", "auto", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
]);

function splitRecognizedThinkingSuffix(modelStr) {
  if (typeof modelStr !== "string") return { cleanModel: modelStr, suffix: null };
  const m = modelStr.match(/^(.*)\(([^()]+)\)\s*$/);
  if (!m) return { cleanModel: modelStr, suffix: null };
  const cleanModel = m[1].trim();
  const raw = m[2].trim().toLowerCase();
  if (!cleanModel || (!RECOGNIZED_THINKING_SUFFIXES.has(raw) && !/^\d+$/.test(raw))) {
    return { cleanModel: modelStr, suffix: null };
  }
  return { cleanModel, suffix: raw };
}

function resolveComboInvocation(modelStr, resolvedInfo = null) {
  const { cleanModel, suffix } = splitRecognizedThinkingSuffix(modelStr);
  if (resolvedInfo && !resolvedInfo.provider && typeof resolvedInfo.model === "string" && resolvedInfo.model) {
    if (resolvedInfo.model === modelStr) return { comboName: modelStr, comboSuffix: null };
    if (resolvedInfo.model === cleanModel) return { comboName: resolvedInfo.model, comboSuffix: suffix };
  }
  return { comboName: cleanModel, comboSuffix: suffix };
}

function applyComboThinkingSuffix(member, suffix) {
  if (!suffix || typeof member !== "string" || !member) return member;
  const { cleanModel, suffix: existing } = splitRecognizedThinkingSuffix(member);
  const base = existing ? cleanModel : member;
  return `${base}(${suffix})`;
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null, options = {}) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponseForClient(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body", options);
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  const rawHeaders = Object.entries(clientRawRequest.headers || {});
  const traceId = normalizeTraceId(request.headers.get(OPERA_TRACE_HEADER));
  const publicHeaders = rawHeaders.filter(([name]) => name.toLowerCase() !== ACCOUNT_WAIT_HEADER &&
    name.toLowerCase() !== OPERA_TRACE_HEADER && name !== CLAUDE_COMPACT_HEADER);
  if (publicHeaders.length !== rawHeaders.length) {
    const headers = Object.fromEntries(publicHeaders);
    clientRawRequest = { ...clientRawRequest, headers };
  }
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  let authenticatedApiKey = false;
  let serverPartsApiKey = null;
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponseForClient(HTTP_STATUS.UNAUTHORIZED, "Missing API key", options);
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponseForClient(HTTP_STATUS.UNAUTHORIZED, "Invalid API key", options);
    }
    authenticatedApiKey = true;
    serverPartsApiKey = apiKey;
  } else {
    // Optional API keys do not gate the request, but a valid one still provides
    // a trustworthy tenant boundary for plaintext Gemini server parts.
    const optionalApiKey = extractClientApiKey(request);
    if (optionalApiKey) {
      try {
        authenticatedApiKey = await isValidApiKey(optionalApiKey);
        if (authenticatedApiKey) serverPartsApiKey = optionalApiKey;
      } catch {
        // Cache identity must not change the acceptance of optional-key requests.
      }
    }
  }

  // Gemini server-side tool parts are plaintext history. Bind their cache to
  // an authenticated API-key tenant or the existing trusted local/CLI caller.
  // A client-declared conversation id alone is not a caller identity.
  let serverPartsTenant = authenticatedApiKey
    ? createHash("sha256").update("gemini-server-parts-tenant\0").update(serverPartsApiKey).digest("hex")
    : null;
  if (!serverPartsTenant) {
    try {
      if (isLocalRequest(request)) serverPartsTenant = "trusted-local";
      else if (await hasValidCliToken(request)) serverPartsTenant = "trusted-cli";
    } catch {
      // Failure to resolve a trusted principal disables caching only.
    }
  }
  options = { ...options, serverPartsTenant };

  // Server-side wait deadline, applied once at the top-level chat boundary. An
  // explicit holdUntil (including null from internal calls) is never overwritten,
  // so recursive and combo calls do not extend the shared deadline. 0 disables waiting.
  if (options.holdUntil === undefined && ACCOUNT_WAIT_DEADLINE_MS > 0) {
    const hint = request.headers.get(ACCOUNT_WAIT_HEADER);
    const limit = hint && /^\d+$/.test(hint) ? Math.min(ACCOUNT_WAIT_DEADLINE_MS, Number(hint)) : ACCOUNT_WAIT_DEADLINE_MS;
    options.holdUntil = limit ? Date.now() + limit : null;
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponseForClient(HTTP_STATUS.BAD_REQUEST, "Missing model", options);
  }

  // Both targets must be authorized before bypass, combo expansion or credential lookup.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return responseErrorForClient(keyAccessDenied, options, "Request not allowed");

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return responseErrorForClient(compactDenied, options, "Request not allowed");
    body.model = modelStr;
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return responseErrorForClient(bypassResponse.response || bypassResponse, options);

  const context = { clientRawRequest, request, apiKey, settings, keyAccess, sessionId, options, traceId };
  const comboModels = await getComboModels(modelStr);
  if (comboModels) return responseErrorForClient(await handleChatCombo(body, modelStr, comboModels, {
    ...context, comboResolvedName: (await getModelInfo(modelStr)).model,
  }), options, "All combo models unavailable");

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const requiredCapabilities = detectRequiredCapabilities(body);
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return responseErrorForClient(await handleComboChat({
      body,
      models: soloAugmented,
      nativeResponseProjection: isNativeGeminiRequest(options) ? getNativeGeminiResponseProjection(clientRawRequest) : null,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m, defer, holdMs) => handleSingleModelChat(b, m, { ...context, deferUnsupported: defer, options: { ...options, holdForMs: holdMs } }),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings),
      holdDeadlineAt: options.holdUntil,
      clientSignal: request?.signal
    }), options, "All combo models unavailable");
  }

  return handleSingleModelChat(body, modelStr, context, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null);
}

// Top-level and nested combos share one request snapshot, but never share an active path.
async function handleChatCombo(body, modelStr, comboModels, context, inheritedComboSuffix = null) {
  const { clientRawRequest, settings, keyAccess, sessionId, deferUnsupported, options } = context;
  const { comboName, comboSuffix: localSuffix } = resolveComboInvocation(modelStr, { model: context.comboResolvedName });
  const comboSuffix = inheritedComboSuffix || localSuffix;
  if (!Array.isArray(comboModels)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid combo members");
  if (context.path?.has(comboName)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Circular combo reference");
  const path = new Set(context.path).add(comboName);
  const members = comboModels.filter((m) => typeof m === "string" && m && !path.has(m));
  if (!members.length) return errorResponse(HTTP_STATUS.BAD_REQUEST, "No reachable combo members");

  const comboCfg = settings.comboStrategies?.[comboName] || settings.comboStrategies?.[modelStr] || {};
  const comboStrategy = comboCfg.fallbackStrategy || settings.comboStrategy || "fallback";
  const required = detectRequiredCapabilities(body);
  let comboLookup = context.comboLookup;
  if (!comboLookup && required.size && members.some((m) => !m.includes("/"))) {
    comboLookup = Object.fromEntries((await getCombos()).map((c) => [c.name, c.models]));
  }
  const capabilityRank = required.size ? createCapabilityRanker(required, comboLookup, path) : null;
  const child = { ...context, path, comboLookup, comboResolvedName: null, deferUnsupported: null };
  if (comboStrategy === "fusion") {
    const panel = [];
    const remaining = [];
    for (const member of members) {
      if (deferUnsupported && capabilityRank?.(member) === CAPABILITY_TIER.UNSUPPORTED) remaining.push(member);
      else panel.push(member);
    }

    // Buffer by seat: parallel replies, retries and late arrivals must not reorder the parent queue.
    const deferred = new Map(panel.map((m) => [m, null]));
    log.info("CHAT", `Combo "${modelStr}" with ${panel.length} models (strategy: fusion)`);
    try {
      return await handleFusionChat({
        body,
        models: panel,
        handleSingleModel: (b, m, isPanel) => {
          const next = deferUnsupported && deferred.has(m)
            ? { ...child, deferUnsupported: (attempts) => deferred.set(m, attempts) }
            : child;
          const member = m;
          if (!isPanel || !clientRawRequest) return handleSingleModelChat(b, member, next, null, comboSuffix);
          const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
          return handleSingleModelChat(b, member, { ...next, clientRawRequest: { ...clientRawRequest, body: cleanBody } }, null, comboSuffix);
        },
        log,
        comboName: modelStr,
        judgeModel: comboCfg.judgeModel,
        tuning: comboCfg.fusionTuning,
      });
    } finally {
      // Send one batch per panel so the outer seat retains both child and local fallbacks.
      const later = [...deferred.values()].filter(Boolean).flat();
      if (remaining.length) {
        later.push({
          model: modelStr,
          lastResort: true,
          run: (b) => handleChatCombo(b, modelStr, remaining, { ...context, comboLookup, deferUnsupported: null }, comboSuffix),
        });
      }
      if (later.length) deferUnsupported(later);
    }
  }

  const augmented = augmentModelsWithCapacityAdapter(members, required, settings, capabilityRank);
  // The outer key grants original members only; adapter additions still need explicit access.
  const models = await filterAdapterModels(keyAccess, augmented, members);
  const adapterAdded = models.filter((m) => !members.includes(m));
  const comboStickyLimit = settings.comboStickyRoundRobinLimit;
  log.info("CHAT", `Combo "${modelStr}" with ${models.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
  return handleComboChat({
    body, models, comboLookup, capabilityRank, deferUnsupported,
    holdDeadlineAt: options.holdUntil,
    clientSignal: context.request?.signal,
    nativeResponseProjection: isNativeGeminiRequest(options) ? getNativeGeminiResponseProjection(clientRawRequest) : null,
    handleSingleModel: withCapacityAdapterStripping(
      (b, m, defer, holdMs) => handleSingleModelChat(
        b, m,
        { ...child, deferUnsupported: defer || null, options: { ...options, holdForMs: holdMs } },
        null, adapterAdded.includes(m) ? null : comboSuffix,
      ),
      adapterAdded
    ),
    log,
    comboName,
    comboStrategy,
    comboStickyLimit,
    sessionId,
    tenant: options.serverPartsTenant,
    smartPolicy: comboCfg.smartPolicy || "smart",
    sessionSticky: comboCfg.sessionSticky !== false,
    confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
    resolveSmartChoice: comboStrategy === "smart"
      ? (b, m) => resolveSmartChoice({ body: b, models: m, routerModel: comboCfg.routerModel, log })
      : null,
  });
}

async function handleSingleModelChat(body, modelStr, context, requestedModel = null, inheritedComboSuffix = null) {
  const { clientRawRequest, request, apiKey, comboLookup, path, options, traceId } = context;
  let accountWaitDeadlineAt = Number.isFinite(options.holdUntil) ? options.holdUntil : null;
  if (Number.isFinite(options.holdForMs)) {
    const memberDeadline = Date.now() + Math.max(0, options.holdForMs);
    accountWaitDeadlineAt = accountWaitDeadlineAt == null ? memberDeadline : Math.min(accountWaitDeadlineAt, memberDeadline);
  }
  if (path?.has(modelStr)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Circular combo reference");
  const nestedOptions = { ...options, holdUntil: accountWaitDeadlineAt };
  if (comboLookup && Object.hasOwn(comboLookup, modelStr) && !modelStr.includes("/")) {
    return handleChatCombo(body, modelStr, comboLookup[modelStr], { ...context, options: nestedOptions, comboResolvedName: modelStr }, inheritedComboSuffix);
  }
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) return handleChatCombo(body, modelStr, comboModels, {
      ...context, options: nestedOptions, comboResolvedName: modelInfo.model,
    }, inheritedComboSuffix);
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponseForClient(HTTP_STATUS.BAD_REQUEST, "Invalid model format", options);
  }

  const { provider } = modelInfo;
  const model = applyComboThinkingSuffix(modelInfo.model, inheritedComboSuffix);

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;
  let lastNativeResponse = null;
  const retryableConnectionIds = new Set();
  let waitedForAccount = false;

  while (true) {
    if (request?.signal?.aborted) return errorResponseForClient(HTTP_STATUS.CLIENT_CLOSED_REQUEST, "Request aborted", options);
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      requestedModel: requestedModel || model,
      ...(provider === "codex" && {
        reportReauth: true,
        ...(Number.isFinite(accountWaitDeadlineAt) && { probeDeadlineAt: accountWaitDeadlineAt }),
        ...(request?.signal && { signal: request.signal }),
      }),
    });
    if (request?.signal?.aborted) return errorResponseForClient(HTTP_STATUS.CLIENT_CLOSED_REQUEST, "Request aborted", options);
    if (provider === "codex" && credentials?.codexReauthRequired && !credentials.connectionId) {
      return errorResponseForClient(HTTP_STATUS.UNAUTHORIZED, CODEX_REAUTH_MESSAGE, options);
    }

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      const now = Date.now();
      const retryAfterMs = credentials?.retryAfter ? new Date(credentials.retryAfter).getTime() : null;
      const hasRetryableExcludedAccount = [...retryableConnectionIds].some((id) => excludeConnectionIds.has(id));
      const lockedByWaitableError = credentials?.allRateLimited
        && (!credentials.lastErrorCode || ACCOUNT_WAITABLE_STATUSES.has(Number(credentials.lastErrorCode)));
      const unlockInsideDeadline = !Number.isFinite(retryAfterMs) || retryAfterMs <= accountWaitDeadlineAt;
      const canWait = accountWaitDeadlineAt && now < accountWaitDeadlineAt && !request?.signal?.aborted
        && unlockInsideDeadline && (lockedByWaitableError || (provider !== "codex" && hasRetryableExcludedAccount));
      if (canWait) {
        const targetMs = Number.isFinite(retryAfterMs) ? retryAfterMs : now + 1000;
        const waitMs = Math.min(Math.max(targetMs - now, 250), accountWaitDeadlineAt - now);
        if (waitMs > 0) {
          waitedForAccount = true;
          log.info("CHAT", `[${provider}/${model}] waiting ${Math.round(waitMs)}ms for a free account (${Math.round((accountWaitDeadlineAt - now) / 1000)}s left)`);
          await sleepAbortable(waitMs, request?.signal);
          if (request?.signal?.aborted) return errorResponseForClient(HTTP_STATUS.CLIENT_CLOSED_REQUEST, "Request aborted", options);
          if (Date.now() < accountWaitDeadlineAt) {
            for (const id of retryableConnectionIds) excludeConnectionIds.delete(id);
            continue;
          }
        }
      }

      if (lastNativeResponse) return lastNativeResponse;
      const waitExpired = (provider === "codex" || waitedForAccount) && accountWaitDeadlineAt && Date.now() >= accountWaitDeadlineAt;
      if (credentials?.allRateLimited) {
        const errorMsg = (provider === "codex" ? credentials.lastError || lastError : lastError || credentials.lastError) || "Unavailable";
        const codex429 = provider === "codex" && Number(credentials.lastErrorCode) === HTTP_STATUS.RATE_LIMITED;
        const status = waitExpired ? HTTP_STATUS.BAD_GATEWAY : codex429 ? HTTP_STATUS.RATE_LIMITED : HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        const response = unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
        const projected = await responseErrorForClient(response, options);
        return lockedByWaitableError ? projected : nonWaitableAccount(projected);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponseForClient(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`, options);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      const expiredStatus = waitExpired && (lastStatus === 429 || lastStatus === HTTP_STATUS.SERVICE_UNAVAILABLE)
        ? HTTP_STATUS.BAD_GATEWAY
        : null;
      return errorResponseForClient(expiredStatus || lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", options, lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);
    if (provider === "codex" && isCodexAccessBlocked(refreshedCredentials)) {
      excludeConnectionIds.add(credentials.connectionId);
      lastStatus = HTTP_STATUS.UNAUTHORIZED;
      lastError = CODEX_REAUTH_MESSAGE;
      lastHeaders = null;
      continue;
    }

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const headroomUrl = chatSettings.headroomEnabled ? await approvedHeadroomUrl(chatSettings.headroomUrl) : null;
    const { active, presets } = chatSettings.customPromptConfig || {};
    const promptPreset = chatSettings.customPromptEnabled && presets?.find(p => p.name === active);
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    if (request?.signal?.aborted) return errorResponseForClient(HTTP_STATUS.CLIENT_CLOSED_REQUEST, "Request aborted", options);
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      accountChanged: excludeConnectionIds.size > 0,
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      traceId,
      saveStreamTrace: streamTraceEnabled() ? saveStreamTrace : undefined,
      ...(provider === "muse" && refreshedCredentials.providerSpecificData?.museCloudflareRelay === true &&
        refreshedCredentials.providerSpecificData.strictProxy === true && {
          resolveMuseReserve: async () => (await getProxyPools()).find(p =>
            p.type === "http" && p.isActive === true && p.strictProxy === true && p.proxyUrl === MUSE_WARP_PROXY && !p.noProxy)?.proxyUrl,
        }),
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!headroomUrl,
      headroomUrl,
      headroomFetch: directFetch,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
      customPromptPairs: promptPreset?.pairs,
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      clientSignal: request?.signal,
      // Detect source format by endpoint + body
      sourceFormatOverride: options.sourceFormatOverride || (request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null),
      serverPartsTenant: options.serverPartsTenant,
      ...(provider === "codex" && {
        refreshCodex: async (denied, status) => {
          const renewed = await checkAndRefreshToken(provider, denied, {
            force: true, reactive: true, accessRejected: status === HTTP_STATUS.UNAUTHORIZED,
          });
          if (isCodexAccessBlocked(renewed)) return { error: "unrecoverable_refresh_error", message: CODEX_REAUTH_MESSAGE };
          if (renewed.codexReauthRequired && renewed.accessToken === denied.accessToken) return { skipped: true };
          if (!renewed.accessToken || renewed.accessToken === denied.accessToken) return null;
          const { accessToken, refreshToken, idToken, expiresAt, expiresIn, lastRefreshAt, providerSpecificData, codexReauthRequired, codexAccessRejected } = renewed;
          return { accessToken, refreshToken, idToken, expiresAt, expiresIn, lastRefreshAt, providerSpecificData, codexReauthRequired, codexAccessRejected };
        },
      }),
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      },
      onRequestFailure: async ({ status, error, resetsAtMs }) => {
        if (provider === "codex" && status === HTTP_STATUS.UNAUTHORIZED) {
          await checkAndRefreshToken(provider, refreshedCredentials, { accessRejected: true, markRejectedOnly: true });
        }
        // Headers may already be sent. Retain the failed stream and make the
        // account/model unavailable to subsequent requests through the usual path.
        if (provider === "antigravity" && (status === 409 || status === 429)) {
          const quotaResetMs = await handleAntigravityQuotaError(
            credentials.connectionId, status, model,
            refreshedCredentials.accessToken, credentials.providerSpecificData
          );
          if (quotaResetMs) return;
        }
        await markAccountUnavailable(credentials.connectionId, status, error, provider, model, resetsAtMs);
      }
    });

    if (result.success) return result.response;
    if (result.response?.headers?.get("x-should-retry") === "false") return chatCoreErrorResponse(result, options);
    if (result.requestScoped) return requestScopedResponse(chatCoreErrorResponse(result, options));
    if (result.status === 499 || request?.signal?.aborted) return chatCoreErrorResponse(result, options);
    if (provider === "codex" && result.codexReauthRequired) {
      excludeConnectionIds.add(credentials.connectionId);
      lastStatus = result.status;
      lastError = result.error;
      lastHeaders = null;
      continue;
    }

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    let shouldFallback;
    if (provider === "antigravity" && quotaResetMs) {
      shouldFallback = true;
      retryableConnectionIds.add(credentials.connectionId);
    } else {
      const unavailable = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs);
      shouldFallback = unavailable.shouldFallback;
      if ((unavailable.cooldownMs || 0) > 0 && ACCOUNT_WAITABLE_STATUSES.has(result.status)) retryableConnectionIds.add(credentials.connectionId);
    }

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      lastNativeResponse = result.nativeResponse === true ? result.response : null;
      continue;
    }

    return chatCoreErrorResponse(result, options);
  }
}
