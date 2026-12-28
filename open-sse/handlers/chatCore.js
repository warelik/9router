import { detectFormat, getTargetFormat, resolveTransport, supportsNativeGemini } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { AntigravityInlineDataError } from "../translator/errors.js";
import { applyThinking, applyNativeGeminiThinking, extractThinking, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { FORMATS } from "../translator/formats.js";
import { RESPONSES_ITEM } from "../translator/schema/blocks.js";
import { toPortableResponsesInput } from "../translator/formats/responsesApi.js";
import { hasUndeliverableAgentMessage, preparePortableCollaboration } from "../translator/concerns/portableCollaboration.js";
import { normalizeClaudePassthrough, anchorClaudeCache, addDefaultThinking } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { createStreamTrace } from "../utils/streamTrace.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { GOOGLE_AI_PLAN_PROVIDER } from "../services/googleAiPlanAuth.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { HTTP_STATUS, PORTABLE_COLLABORATION, TOKEN_SAVER_HEADER, DEFAULT_PROVIDER_THINKING_BUDGET, REWRITTEN_RESPONSE_HEADERS, AISTUDIO_NATIVE_GEMINI_API_VERSION, NATIVE_GEMINI_ERROR_STATUSES } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { getExecutor } from "../executors/index.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { injectCustomPrompt } from "../rtk/customPrompt.js";
import { applyReaAllow } from "../translator/concerns/systemPrompt.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType } from "../translator/concerns/toolCall.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { isMuseCodeSubscription } from "../utils/museCloaking.js";
import { getNativeGeminiResponseProjection } from "../utils/streamHelpers.js";
import { unwrapGoogleAiPlanSignaturesForNativeGemini } from "../utils/googleAiPlanSignature.js";
import { captureReasoning, prepareReasoningInput } from "../services/codexThinkingStore.js";
import {
  captureSignedTurns, cleanChatMessage, completeImportedToolHistory, isolateThinkingBlocks, prepareSignedTurns, reasoningScope,
} from "../services/thoughtSignatureStore.js";
import { captureClaudeThinking, prepareClaudeTurns } from "../services/claudeThinkingStore.js";

export function stripContinuityFields(body) {
  if (Array.isArray(body?.messages)) body.messages = body.messages.map(cleanChatMessage);
  return body;
}

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
export async function handleChatCore({ body, modelInfo, credentials, accountChanged = false, log, onCredentialsRefreshed, refreshCodex, resolveMuseReserve, onRequestSuccess, onRequestFailure, onDisconnect, clientRawRequest, clientSignal, connectionId, traceId, saveStreamTrace, userAgent, apiKey, ccFilterNaming, rtkEnabled, headroomEnabled, headroomUrl, headroomFetch, headroomCompressUserMessages, headroomTimeoutMs, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, customPromptEnabled, customPrompt, customPromptPairs, reaAllowEnabled, pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, serverPartsTenant = undefined, providerThinking, providerOverrides }) {
  if (credentials) credentials._geminiServerPartsSessionId = null;
  const { provider, model } = modelInfo;
  if (clientSignal?.aborted) return createErrorResult(HTTP_STATUS.CLIENT_CLOSED_REQUEST, "Request aborted");
  const requestStartTime = Date.now();
  // Stable per-session color so all lines of one CLI conversation share a tag
  const sessionSeed = (() => {
    try {
      return resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId, scope: provider });
    } catch {
      return connectionId || "";
    }
  })();
  const reqTag = log?.tagForSession ? log.tagForSession(sessionSeed) : (log?.nextTag ? log.nextTag() : "");

  const sourceFormat = sourceFormatOverride || detectFormat(body);

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation.
  // Per-model guard: only use the transport when the model declares support for that
  // sourceFormat — opencode-go models differ in endpoint support (kimi/glm only do
  // /chat/completions), so without this guard a claude-format request would wrongly
  // route kimi to /messages.
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  // Per-model guard: when a model declares supportedFormats, only use the
  // sourceFormat-matched transport if that format is declared (opencode-go models
  // differ — kimi/glm only do /chat/completions). Undeclared models keep the
  // upstream default (use the transport), preserving behavior for glm/deepseek/...
  // When the client's wire format is NOT among the model's supportedFormats, fall
  // back to the transport for the model's declared targetFormat so the URL always
  // matches the translated body. Without this, a Responses-only model (e.g. Muse
  // Spark: supportedFormats ["openai-responses"]) requested by an OpenAI client is
  // translated to the Responses body (`input`) yet POSTed to the default Chat
  // Completions URL, and upstream rejects it: "unknown parameter `input`".
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  // Muse Code subscriptions are accepted only on Responses, including dynamic
  // passthrough models that have no registry entry. Pay-as-you-go API keys keep
  // the ordinary source/model transport selection above.
  const museCodeTransport = provider === "muse" && isMuseCodeSubscription(credentials)
    ? resolveTransport(provider, FORMATS.OPENAI_RESPONSES)
    : null;
  const useTransport = museCodeTransport || ((!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : modelTargetTransport);
  // A source-format-matched endpoint keeps the request lossless. Prefer it
  // over a model-level targetFormat, which is only the fallback for clients
  // whose wire format has no supported transport (for example MiniMax-M3:
  // OpenAI clients should stay on /chat/completions; other clients can fall
  // back to its declared Claude target).
  const nativeAntigravity = sourceFormat === FORMATS.GEMINI && provider === "antigravity"
    && supportsNativeGemini(provider, model);
  // The executor unwraps Cloud Code responses into Gemini for this source only.
  // Its global Antigravity format remains in use for OpenAI/Claude/IDE clients.
  const targetFormat = nativeAntigravity ? FORMATS.GEMINI
    : useTransport?.format || modelTargetFormat || getTargetFormat(provider, credentials);
  const nativeGemini = sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI;
  // A response projection can intentionally hide the native completion field.
  // Keep this metadata out of the provider body and cache prefix.
  const nativeResponseProjection = nativeGemini ? getNativeGeminiResponseProjection(clientRawRequest) : null;
  // When the model guard rejects the source-matched transport, translation
  // must dispatch to the transport matching its target wire format.
  const effectiveTransport = useTransport || resolveTransport(provider, targetFormat);
  if (effectiveTransport && credentials) credentials.runtimeTransport = effectiveTransport;
  const stripList = getModelStrip(alias, model);

  // Inject provider-level thinking config override (only if client hasn't set)
  // on/off → extended type (body.thinking), none/low/medium/high → effort type (body.reasoning_effort)
  const hasResponsesEffort = sourceFormat === FORMATS.OPENAI_RESPONSES && body.reasoning?.effort != null;
  if (!nativeGemini && !hasResponsesEffort && providerThinking?.mode && providerThinking.mode !== "auto") {
    const mode = providerThinking.mode;
    if (mode === "on" && !body.thinking) {
      console.log("Injecting provider-level thinking config override: on");
      body = { ...body, thinking: { type: "enabled", budget_tokens: DEFAULT_PROVIDER_THINKING_BUDGET } };
    } else if (mode === "off" && !body.thinking) {
      body = { ...body, thinking: { type: "disabled" } };
    } else if (!body.reasoning_effort) {
      body = { ...body, reasoning_effort: mode };
    }
  }

  const upstreamModel = getModelUpstreamId(alias, model, body);

  // Per-request opt-out: client can bypass all token savers via header
  const tokenSaverEnabled = clientRawRequest?.headers?.[TOKEN_SAVER_HEADER]?.toLowerCase() !== "off";

  // Cursor's translator rewrites tool_result into user text, so RTK must run on
  // the source body before translation. Every other pair translates the tool
  // shapes 1:1 — keep the post-translate pass there so those providers are
  // untouched (and a retry never re-compresses an already-compressed body).
  const preTranslateRtk = provider === "cursor"
    ? compressMessages(body, tokenSaverEnabled && rtkEnabled)
    : null;
  const preTranslateRtkLine = formatRtkLog(preTranslateRtk);
  if (preTranslateRtkLine) console.log(preTranslateRtkLine);

  const clientRequestedStreaming = body.stream === true || (body.stream !== false && (sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI));
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true;
  let stream = providerRequiresStreaming ? true : (body.stream !== false);

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image|imagen|image-generation/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // Check client Accept header preference for non-streaming requests
  // This fixes AI SDK compatibility where clients send Accept: application/json
  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  const codexCompact = provider === "codex" && body?._compact === true;
  if (codexCompact && (sourceFormat !== FORMATS.OPENAI_RESPONSES
    || !(typeof body.input === "string" ? body.input.trim().length > 0
      : Array.isArray(body.input) && body.input.some(item => item != null && item.type !== RESPONSES_ITEM.COMPACTION_TRIGGER)))) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Codex compaction requires the full Responses input history.");
  }
  if (sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat !== FORMATS.OPENAI_RESPONSES
    && Array.isArray(body.input) && body.input.some(item => item?.type === RESPONSES_ITEM.COMPACTION)) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST,
      "This history contains a Responses compaction item that cannot be translated to this provider's format. Use a Responses route or send a plaintext summary.");
  }
  // Reject opaque-only tasks before a translator or strict Responses transport drops their payload; readable mixed histories keep the provider's existing contract.
  if (sourceFormat === FORMATS.OPENAI_RESPONSES
    && (targetFormat !== FORMATS.OPENAI_RESPONSES || effectiveTransport?.quirks?.portableResponsesInput)
    && hasUndeliverableAgentMessage(body.input)) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST,
      "This history contains an encrypted Codex agent_message that this provider cannot read. Enable portable collaboration on the parent and start a new child with a plaintext task; existing encrypted task history cannot be recovered by this route.");
  }
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // Native passthrough: CLI tool and provider are the same ecosystem
  // Skip all translation/normalization — only model and Bearer are swapped
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = nativeGemini || isNativePassthrough(clientTool, provider);

  // Expose raw client headers to translators/executors for session-id resolution
  if (credentials) credentials.rawHeaders = clientRawRequest?.headers || {};
  if (provider === "antigravity" && credentials) credentials.nativeGeminiPassthrough = nativeAntigravity;
  if (nativeGemini && credentials) {
    credentials.nativeGeminiPassthrough = true;
    credentials.nativeGeminiRequest = {
      query: clientRawRequest?.queryParams,
      headers: clientRawRequest?.headers || {},
      // Client and provider versions are separate routing decisions. The
      // local browser-authenticated Gemini bridges use their beta wire.
      apiVersion: (provider === "aistudio" || provider === "gemini-web2api" || provider === "antigravity2api") ? AISTUDIO_NATIVE_GEMINI_API_VERSION : clientRawRequest?.apiVersion,
    };
  }

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal: undefined });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
  }

  const reasoning = reasoningScope({ provider, model: stripThinkingSuffix(upstreamModel), connectionId, credentials,
    headers: clientRawRequest?.headers, body, apiKey, sourceFormat, targetFormat, accountChanged });
  const claudeBinding = reasoning.policy.adapter === "claude" && reasoning.capture ? reasoning : null;
  body = isolateThinkingBlocks(body, reasoning);
  let translatedBody;
  let toolNameMap;
  let customToolNames;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    if (nativeGemini) {
      translatedBody = applyNativeGeminiThinking(upstreamModel, translatedBody, provider, providerThinking);
      // Routing/action controls belong to the router, not GenerateContent JSON.
      delete translatedBody.model;
      delete translatedBody.stream;
    }
    if (provider === "codex") {
      const suffixThinking = {};
      applyThinking(sourceFormat, upstreamModel, suffixThinking, provider);
      if (suffixThinking.reasoning_effort) {
        const reasoning = translatedBody.reasoning;
        translatedBody.reasoning = {
          ...(reasoning && typeof reasoning === "object" && !Array.isArray(reasoning) ? reasoning : {}),
          effort: suffixThinking.reasoning_effort,
        };
        delete translatedBody.reasoning_effort;
      }
    }
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, translatedBody.model, provider, claudeBinding);
  } else {
    try {
      const replayTenant = !reasoning.allowHistory ? null
        : serverPartsTenant && reasoning.gemini ? JSON.stringify([serverPartsTenant, reasoning.owner]) : serverPartsTenant;
      translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool, replayTenant, claudeBinding);
    } catch (error) {
      if (error instanceof AntigravityInlineDataError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message);
      throw error;
    }
    if (!translatedBody) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames ? new Set(translatedBody._customToolNames) : null;
    delete translatedBody._customToolNames;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
    // Strict Responses upstreams (quirks.portableResponsesInput) reject Codex
    // multi-agent/delegation history items — rewrite them to portable shapes.
    if (effectiveTransport?.quirks?.portableResponsesInput
      && targetFormat === FORMATS.OPENAI_RESPONSES
      && Array.isArray(translatedBody.input)) {
      translatedBody.input = toPortableResponsesInput(translatedBody.input);
    }
  }

  const portableCollaboration = Object.entries(clientRawRequest?.headers || {}).some(
    ([name, value]) => name.toLowerCase() === PORTABLE_COLLABORATION.header && String(value).toLowerCase() === "true");
  if (portableCollaboration && sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat === FORMATS.OPENAI_RESPONSES) {
    const prepared = preparePortableCollaboration(translatedBody);
    translatedBody = prepared.body;
    if (prepared.toolNameMap.size) toolNameMap = new Map([...(toolNameMap || []), ...prepared.toolNameMap]);
  }
  if (Array.isArray(body.input) || sourceFormat === FORMATS.OPENAI_RESPONSES) stripContinuityFields(translatedBody);

  // Tool normalization: MCP-equivalent built-in dedup (Claude clients) + same-name
  // dedup for DeepSeek models (upstream rejects duplicate tool names on all endpoints).
  if (Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools, { clientTool, model, messages: translatedBody.messages });
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  // Request line: one correlated summary (fmt + thinking + counts + account)
  if (log?.line) {
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || body.messages?.length || body.input?.length || 0;
    const toolN = translatedBody.tools?.length || body.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    log.line(reqTag, "▶", parts.join(" · "));
  }

  // TTS models don't support tool messages/function calling
  if (getModelType(alias, model) === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  // Claude tool schema requires `type` to be explicitly set; strict gateways (e.g., MiniMax)
  // reject legacy payloads that omit it with HTTP 400. Default to "custom" when missing.
  // Provider-scoped via quirks (shouldDefaultClaudeToolType): only gateways that declare
  // requireClaudeToolType get the explicit type. Applying it unconditionally breaks
  // Claude-format endpoints that only accept the legacy typeless tool shape — DeepSeek's
  // Anthropic-compatible endpoint 400s with "unknown variant `custom`" (#3905).
  if (shouldDefaultClaudeToolType(provider, finalFormat, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = defaultClaudeToolType(translatedBody.tools);
  }

  // RTK: compress tool_result content. Skipped when already done pre-translate.
  const rtkStats = preTranslateRtk || compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled);

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled, url: headroomUrl, fetchImpl: headroomFetch, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, timeoutMs: headroomTimeoutMs, diagnostics: headroomDiagnostics });
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but messages and outbound JSON shrank <5% | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Token-saver flags accumulator for the single "⚙" log line below.
  const xf = [];

  if (rtkStats?.hits?.length) xf.push(`RTK:${rtkStats.hits.length}`);

  // REA allow: strip built-in security-policy paragraphs, then inject REA guidance for every client.
  if (reaAllowEnabled && applyReaAllow(translatedBody, finalFormat)) {
    xf.push("REAALLOW");
  }

  // Caveman: inject terse-style system prompt
  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }

  // Keep examples out of the original request, session detection and compression.
  if (customPromptEnabled) {
    const pairs = body.previous_response_id || body.conversation ? null : customPromptPairs;
    const originalInput = translatedBody.input;
    if (injectCustomPrompt(translatedBody, finalFormat, customPrompt, pairs)) {
      xf.push(`CUSTOMPROMPT:${customPrompt?.trim().length || 0}c${pairs?.length ? `+${pairs.length}pairs` : ""}`);
      // Codex derives its cache key from the first assistant turn unless given the original session.
      if (provider === "codex" && pairs?.length && originalInput !== translatedBody.input &&
          !translatedBody.prompt_cache_key && sessionSeed && sessionSeed !== connectionId) {
        translatedBody.prompt_cache_key = sessionSeed;
      }
    }
  }

  // PXPIPE: image bulky context (Claude-format bodies only), last saver before dispatch
  let pxpipeSummary = null;
  if (pxpipeEnabled) {
    const pxpipeResult = await compressWithPxpipe(translatedBody, {
      enabled: true, format: finalFormat, model: upstreamModel,
      minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
    });
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    if (pxpipeSummary?.applied) xf.push(`PXPIPE:${pxpipeSummary.imageCount}img`);
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch { /* stats must not break requests */ }
  }

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  // Pin cache breakpoints to the final body — every saver above can reshape
  // system/tools/messages, and a stale anchor costs a full prefix rewrite.
  if (passthrough && clientTool === "claude") anchorClaudeCache(translatedBody);

  // Restore after prompt and tool transforms so changed history cannot match an old turn.
  if (!reasoning.codex && reasoning.policy.adapter === "responses" && Array.isArray(translatedBody.input)) {
    translatedBody = { ...translatedBody, input: prepareReasoningInput(translatedBody.input, reasoning, translatedBody) };
  } else if (claudeBinding) {
    prepareClaudeTurns(translatedBody, claudeBinding);
  } else if (!isImageGenModel) {
    prepareSignedTurns(translatedBody, reasoning);
    // The issuer is indexed by the whole Plan envelope, not by its inner signatures.
    if (nativeGemini && provider !== GOOGLE_AI_PLAN_PROVIDER) {
      translatedBody = unwrapGoogleAiPlanSignaturesForNativeGemini(translatedBody);
    }
    completeImportedToolHistory(translatedBody, reasoning);
  }
  if (targetFormat === FORMATS.CLAUDE) addDefaultThinking(translatedBody, provider, reasoning.policy);

  const executor = getExecutor(provider);
  const pending = trackPendingRequest(model, provider, connectionId, true);
  const trackDone = () => pending?.finish();
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  const streamController = createStreamController({
    clientSignal,
    onDisconnect,
    onFinish: trackDone,
    onActivity: pending?.touch,
    log, provider, model, reqTag
  });

  const proxyOptions = {
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
    // Strict pools must never silently fall back to a direct connection —
    // honored on the Cursor AgentService h2 path and in proxyFetch (#4333).
    proxyPoolId: credentials?.providerSpecificData?.connectionProxyPoolId || null,
    strictProxy: credentials?.providerSpecificData?.strictProxy === true,
  };
  const nativeResponses = sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat === FORMATS.OPENAI_RESPONSES;
  const streamTrace = nativeResponses && stream && clientRequestedStreaming
    ? createStreamTrace({ traceId, requestStartTime, connectionId, proxyOptions, save: saveStreamTrace })
    : null;
  const isMuse = provider === "muse";
  const noRetry = { "x-should-retry": "false" };
  if (isMuse && resolveMuseReserve) {
    proxyOptions.resolveMuseReserve = resolveMuseReserve;
    proxyOptions.onMuseRoute = route => {
      streamTrace?.route(route);
      if (!streamTrace && route === "warp") log?.info?.("PROXY", "MUSE | primary connect failed; using WARP reserve");
    };
  }

  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
  } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      // Keep raw if URL parsing fails
    }

    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }

  // Execute request
  let providerResponse, providerUrl, providerHeaders, finalBody;
  // Most executors return their registry format. Cursor AgentService is an
  // exception: it is decoded by the executor into OpenAI-compatible output.
  let providerResponseFormat = targetFormat;
  try {
    const result = await executor.execute({
      model: nativeGemini ? stripThinkingSuffix(upstreamModel) : model,
      body: translatedBody,
      stream,
      clientRequestedStreaming,
      credentials,
      providerSessionId: sessionSeed,
      ...(reasoning?.codex && { reasoningScope: reasoning }),
      ...(claudeBinding && { claudeBinding }),
      clientTool,
      signal: streamController.signal,
      log,
      proxyOptions,
      providerOverrides,
    });
    providerResponse = result.response;
    streamTrace?.headers(providerResponse);
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    providerResponseFormat = result.responseFormat || targetFormat;
    const renamedToolNames = takeRenamedToolNames(translatedBody);
    if (renamedToolNames?.size) {
      toolNameMap = new Map([...(toolNameMap || []), ...renamedToolNames]);
    }
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
  } catch (error) {
    const cancelled = nativeResponses || isMuse ? clientSignal?.aborted === true : error?.name === "AbortError";
    const timedOut = (nativeResponses || isMuse) && !cancelled && error?.name === "TimeoutError";
    const status = cancelled ? HTTP_STATUS.CLIENT_CLOSED_REQUEST : timedOut ? HTTP_STATUS.GATEWAY_TIMEOUT : HTTP_STATUS.BAD_GATEWAY;
    if (isMuse) streamController.handleComplete();
    streamTrace?.finish({ status, cause: cancelled ? "client_signal" : timedOut ? "timeout" : providerResponse ? "unknown" : "network" });
    pending?.finish(true);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${status}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    if (cancelled) {
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    const errMsg = formatProviderError(error, provider, model, status);
    if (log?.errorLine) {
      log.errorLine(reqTag, "✗", `ERROR ${status} · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${errMsg}${error.stack ? `\n    ${error.stack}` : ""}`);
    }
    return createErrorResult(status, errMsg, undefined, isMuse ? noRetry : null);
  }

  let codexRefreshBlocked;
  // Handle 401/403 - try token refresh (skip for noAuth providers)
  if (!executor.noAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
    try {
      // Mutate credentials after each successful refresh: rotating refresh_token
      // providers (xAI/grok-cli) issue a new RT on every refresh; without this,
      // refreshWithRetry's 2nd/3rd attempt reuses the already-consumed RT →
      // invalid_grant → auth_failed retryable=false.
      const newCredentials = await refreshWithRetry(async () => {
        if (refreshCodex) return refreshCodex(credentials, providerResponse.status);
        const result = await executor.refreshCredentials(credentials, log);
        if (result?.refreshToken && result.refreshToken !== credentials.refreshToken) {
          if (result.accessToken) credentials.accessToken = result.accessToken;
          credentials.refreshToken = result.refreshToken;
        }
        return result;
      }, 3, log);
      if (refreshCodex && newCredentials?.error === "unrecoverable_refresh_error") {
        codexRefreshBlocked = newCredentials.message;
      } else if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        if (log?.line) log.line(reqTag, "🔑", `TOKEN REFRESHED · ${provider}/${model}`);
        Object.assign(credentials, newCredentials);
        if (!refreshCodex && onCredentialsRefreshed) {
          try { await onCredentialsRefreshed(newCredentials); } catch (e) { log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`); }
        }
        try {
          const retryResult = await executor.execute({
            model: nativeGemini ? stripThinkingSuffix(upstreamModel) : model,
            body: translatedBody,
            stream,
            clientRequestedStreaming,
            credentials,
            providerSessionId: sessionSeed,
            ...(reasoning?.codex && { reasoningScope: reasoning }),
            ...(claudeBinding && { claudeBinding }),
            clientTool,
            signal: streamController.signal,
            log,
            proxyOptions,
            providerOverrides,
          });
          if (retryResult.response.ok || refreshCodex) {
            if (refreshCodex) providerResponse.body?.cancel().catch(() => {});
            providerResponse = retryResult.response;
            streamTrace?.headers(providerResponse);
            providerUrl = retryResult.url;
            providerResponseFormat = retryResult.responseFormat || targetFormat;
          }
        } catch { log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`); }
      } else if (!newCredentials?.skipped) {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
      }
    } catch (e) {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  // Provider returned error
  if (!providerResponse.ok) {
    const museTimeout = isMuse && providerResponse.status === 524;
    const museTimeoutMessage = "Muse HTTP 524: upstream timeout; generation outcome unknown";
    streamTrace?.finish({ status: providerResponse.status, cause: "upstream_http" });
    let nativeErrorResponse = null;
    if (nativeGemini) {
      const headers = new Headers(providerResponse.headers);
      // fetch exposes decoded bytes; forwarding compressed-length headers makes
      // native clients decompress them twice or wait for bytes that cannot arrive.
      for (const name of REWRITTEN_RESPONSE_HEADERS) headers.delete(name);
      headers.set("Access-Control-Allow-Origin", "*");
      nativeErrorResponse = new Response(providerResponse.clone().body, {
        status: providerResponse.status, statusText: providerResponse.statusText, headers,
      });
    }
    if (museTimeout) providerResponse.body?.cancel().catch(() => {});
    const { statusCode, message, resetsAtMs } = museTimeout
      ? { statusCode: 524, message: museTimeoutMessage }
      : await parseUpstreamError(providerResponse, executor).finally(() => pending?.finish(true));
    if (museTimeout) {
      pending?.finish(true);
      streamController.handleComplete();
    }
    if (nativeErrorResponse && provider === GOOGLE_AI_PLAN_PROVIDER) {
      const payload = await nativeErrorResponse.clone().json().catch(() => null);
      const upstreamError = (Array.isArray(payload) ? payload[0] : payload)?.error;
      const details = upstreamError && typeof upstreamError === "object" && !Array.isArray(upstreamError) ? upstreamError : {};
      const canonical = !Array.isArray(payload) && statusCode === nativeErrorResponse.status && details.code === statusCode
        && typeof details.status === "string" && typeof details.message === "string";
      if (!canonical) {
        const headers = nativeErrorResponse.headers;
        headers.set("Content-Type", "application/json");
        nativeErrorResponse = Response.json({ error: {
          ...details,
          code: statusCode,
          status: NATIVE_GEMINI_ERROR_STATUSES[statusCode] || "INTERNAL",
          message: payload ? message : `Upstream error: ${statusCode}`,
        } }, { status: statusCode, headers });
      }
    }
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      response: { error: message, status: statusCode, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    if (log?.errorLine) {
      const urlStr = providerUrl ? `\n    URL: ${providerUrl}` : "";
      log.errorLine(reqTag, "✗", `ERROR ${statusCode} · ${provider}/${model} · ${Date.now() - requestStartTime}ms${urlStr}\n    ${errMsg}`);
    }
    reqLogger.logError(new Error(message), finalBody || translatedBody);
    if (museTimeout) return createErrorResult(statusCode, museTimeoutMessage, undefined, noRetry);
    if (codexRefreshBlocked) {
      return { ...createErrorResult(statusCode, codexRefreshBlocked), codexReauthRequired: true };
    }
    const result = createErrorResult(statusCode, errMsg, resetsAtMs, upstreamResponseHeaders(providerResponse.headers));
    return nativeErrorResponse ? { ...result, response: nativeErrorResponse, nativeResponse: true } : result;
  }

  // Claude OAuth and Codex observe their own responses after handling provider-specific retries.
  if ((reasoning.capture || reasoning.trackIssuer) && !reasoning.policy.captureInExecutor && providerResponseFormat === targetFormat) {
    if (reasoning.policy.adapter === "responses") providerResponse = captureReasoning(providerResponse, reasoning);
    else if (claudeBinding) providerResponse = captureClaudeThinking(providerResponse, claudeBinding);
    else providerResponse = captureSignedTurns(providerResponse, reasoning);
  }
  const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, onRequestFailure, pxpipe: pxpipeSummary, reqTag, log, nativeResponseProjection, traceId };
  const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
  pending?.touch();

  const protectMuseResult = result => {
    if (!isMuse) return result;
    if (!result.success && clientSignal?.aborted) {
      return createErrorResult(HTTP_STATUS.CLIENT_CLOSED_REQUEST, "Request aborted", undefined, noRetry);
    }
    result.response?.headers.set("x-should-retry", "false");
    return result;
  };
  try {
    // Provider forced streaming but client wants JSON. The Responses wire always
    // streams upstream (openaiToOpenAIResponsesRequest pins stream:true), so a
    // non-stream OpenAI/native client behind a Responses upstream must also take
    // this path — handleForcedSSEToJson returns null when the body is not SSE.
    if (!clientRequestedStreaming && (providerRequiresStreaming || providerResponseFormat === FORMATS.OPENAI_RESPONSES)) {
      const result = await handleForcedSSEToJson({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, customToolNames, toolNameMap, trackDone, appendLog, codexCompact });
      if (result) { streamController.handleComplete(); return protectMuseResult(result); }
    }

    // True non-streaming response
    if (!stream) {
      const result = await handleNonStreamingResponse({ ...sharedCtx, credentials, providerResponse, sourceFormat, targetFormat: providerResponseFormat, reqLogger, toolNameMap, customToolNames, trackDone, appendLog });
      streamController.handleComplete();
      return protectMuseResult(result);
    }

    // Streaming response
    const { onStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx, targetFormat: providerResponseFormat });
    return await handleStreamingResponse({
      ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent,
      reqLogger, toolNameMap, customToolNames, streamController, streamDetailId, credentials,
      onStreamComplete, onTerminal: trackDone, streamTrace, preventReplay: isMuse,
    });
  } catch (error) {
    const cancelled = isMuse && clientSignal?.aborted === true;
    const status = cancelled ? HTTP_STATUS.CLIENT_CLOSED_REQUEST : HTTP_STATUS.BAD_GATEWAY;
    streamTrace?.finish({ status, cause: cancelled ? "client_signal" : "unknown", missingTerminal: true });
    pending?.finish(true);
    if (isMuse) {
      streamController.handleComplete();
      providerResponse.body?.cancel().catch(() => {});
      await appendLog({ status: `FAILED ${status}` });
      return createErrorResult(status, cancelled ? "Request aborted" : "Muse response could not be processed; generation outcome unknown", undefined, noRetry);
    }
    throw error;
  }
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
