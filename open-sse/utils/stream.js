import { translateResponse, initState } from "../translator/index.js";
import { FORMATS } from "../translator/formats.js";
import { GEMINI_FINISH, RESPONSES_EVENT, RESPONSES_STATUS } from "../translator/schema/index.js";
import { PROVIDERS } from "../config/providers.js";
import { HTTP_STATUS, NATIVE_GEMINI_FINISH_REASON_FIELDS, NATIVE_GEMINI_CANDIDATE_MASK_PREFIXES, NATIVE_GEMINI_FORMATS } from "../config/runtimeConfig.js";
import { liftReasoningAliases } from "../translator/concerns/reasoning.js";
import { appendRequestLog } from "@/lib/usageDb.js";
import { extractUsage, mergeUsage, hasValidUsage, estimateUsage, logUsage, addBufferToUsage, filterUsageForFormat, COLORS } from "./usageTracking.js";
import {
  parseSSELine, hasValuableContent, fixInvalidId, formatSSE, ensureStreamToolCallIds, buildStreamErrorBytes,
  isValidNativeGeminiResponse,
} from "./streamHelpers.js";
import { restoreToolNames } from "./opencodeFingerprint.js";
import { convertMuseCustomStreamEvent, normalizeMuseFunctionCallArguments, restoreMuseNamespaceCalls } from "./museCloaking.js";
import { getOpenAIResponsesEventName, isOpenAIResponsesTerminalEvent, formatIncompleteOpenAIResponsesStreamFailure, responsesFailureStatus } from "./responsesStreamHelpers.js";
import { dbg, isDebugEnabled } from "./debugLog.js";
import { recordMuseSubscriptionUsage } from "../services/usage/muse.js";

import { SSE_DONE, SSE_DONE_PAYLOAD, SSE_HEADERS, SSE_HEADERS_NO_BUFFER } from "./sseConstants.js";

export { COLORS, formatSSE };
export { SSE_DONE, SSE_HEADERS, SSE_HEADERS_NO_BUFFER };

// sharedEncoder is stateless — safe to share across streams
const sharedEncoder = new TextEncoder();

/**
 * Stream modes
 */
const STREAM_MODE = {
  TRANSLATE: "translate",    // Full translation between formats
  PASSTHROUGH: "passthrough" // No translation, normalize output, extract usage
};

// Upper bound on the deferred response.completed wait: a chat->responses stream
// that saw finish_reason without usage must not hold the client's terminal event
// forever when the upstream stalls with no usage trailer and no [DONE].
const PENDING_COMPLETION_FLUSH_MS = 3000;
const CLAUDE_MESSAGE_STOP = "message_stop";

// Google response filtering uses fields/$fields or X-Goog-FieldMask. Empty
// masks mean all fields; slash paths and parenthesized selectors are supported:
// https://docs.cloud.google.com/apis/docs/system-parameters
// https://developers.google.com/workspace/drive/api/guides/fields-parameter
// Require a terminal only when every supplied projection clearly retains it.
// Unknown selectors remain transparent instead of fabricating a failure.
function restoreSseEvent(lines, toolNameMap) {
  const dataIndex = lines.findIndex(line => line.startsWith("data:"));
  if (!toolNameMap?.size || dataIndex < 0) return lines.join("\n");
  const payload = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
  let parsed;
  try { parsed = JSON.parse(payload); }
  catch { return lines.join("\n"); }
  const restored = restoreToolNames(parsed, toolNameMap);
  if (restored === parsed) return lines.join("\n");
  return lines.flatMap((line, index) => {
    if (index === dataIndex) return ["data: " + JSON.stringify(restored)];
    return line.startsWith("data:") ? [] : [line];
  }).join("\n");
}

function nativeCandidateFieldIsVisible(projection, field) {
  return (projection?.masks || []).every(value => {
    const mask = String(value ?? "").replace(/\s/g, "");
    if (!mask) return true;
    const paths = [], prefixes = [];
    let token = "";
    const path = () => [prefixes.at(-1), token.replaceAll(".", "/")].filter(Boolean).join("/");
    for (const character of mask) {
      if (character === "(") {
        if (!token) return false;
        prefixes.push(path());
        token = "";
      } else if (character === "," || character === ")") {
        if (token) paths.push(path());
        token = "";
        if (character === ")" && !prefixes.pop()) return false;
      } else if (/[A-Za-z0-9_*/.]/.test(character)) token += character;
      else return false;
    }
    if (prefixes.length) return false;
    if (token) paths.push(path());
    const aliases = field === "finishReason" ? NATIVE_GEMINI_FINISH_REASON_FIELDS : [field];
    return paths.some(selected => [...NATIVE_GEMINI_CANDIDATE_MASK_PREFIXES, ...aliases.map(name => `candidates/${name}`)].includes(selected));
  });
}

/**
 * Create unified SSE transform stream
 * @param {object} options
 * @param {string} options.mode - Stream mode: translate, passthrough
 * @param {string} options.targetFormat - Provider format (for translate mode)
 * @param {string} options.sourceFormat - Client format (for translate mode)
 * @param {string} options.provider - Provider name
 * @param {object} options.reqLogger - Request logger instance
 * @param {string} options.model - Model name
 * @param {string} options.connectionId - Connection ID for usage tracking
 * @param {object} options.body - Request body (for input token estimation)
 * @param {function} options.onStreamComplete - Callback when stream completes (content, usage)
 * @param {string} options.apiKey - API key for usage tracking
 */
export function createSSEStream(options = {}) {
  const {
    mode = STREAM_MODE.TRANSLATE,
    targetFormat,
    sourceFormat = FORMATS.OPENAI,
    provider = null,
    reqLogger = null,
    toolNameMap = null,
    customToolNames = null,
    model = null,
    connectionId = null,
    body = null,
    onStreamComplete = null,
    onTerminal = null,
    apiKey = null,
    credentials = null,
    nativeJson = false,
    nativeResponseProjection = null,
    onNativeResponseSuccess = null
  } = options;

  let buffer = "";
  let nativeSseEvent = [];
  let nativeForwardedUnterminated = false;
  let pendingTrailingCr = false;
  let usage = null;
  // The client's wire protocol determines termination, regardless of which
  // provider serves it. Native Gemini SSE ends at EOF and carries arbitrary
  // Parts/metadata that must not pass through Chat normalization.
  const nativeGeminiPassthrough = mode === STREAM_MODE.PASSTHROUGH &&
    NATIVE_GEMINI_FORMATS.includes(sourceFormat);
  const observeNativeGeminiTransform = mode === STREAM_MODE.TRANSLATE
    && sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI
    && typeof onNativeResponseSuccess === "function";
  const transformNativeGeminiJson = mode === STREAM_MODE.TRANSLATE
    && sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI && nativeJson;
  const observesResponses = sourceFormat === FORMATS.OPENAI_RESPONSES &&
    (mode === STREAM_MODE.PASSTHROUGH || targetFormat === FORMATS.OPENAI_RESPONSES);
  const observeNativeFinishReason = nativeCandidateFieldIsVisible(nativeResponseProjection, "finishReason");
  const observeNativeCandidateIndex = nativeCandidateFieldIsVisible(nativeResponseProjection, "index");

  // Tool-call ids already sent to the client, keyed by the tool-call index.
  // A late fragment that opens a NEW index without an id must not reach the
  // client as-is: strict OpenAI-compatible SDKs abort the turn on a
  // tool_call without a string id (#4992).
  const seenToolCallIds = new Map();

  // Muse custom tools travel upstream as functions (see
  // normalizeMuseResponsesTools); on this no-translation path their calls
  // are converted back per event, which needs their wire names plus a
  // per-item argument buffer. An `event:` line is held until its data line
  // is seen, because conversion may suppress or rename the event.
  const passthroughCustomToolNames = mode === STREAM_MODE.PASSTHROUGH && customToolNames
    ? new Set(customToolNames)
    : null;
  const musePassthrough = mode === STREAM_MODE.PASSTHROUGH && provider === "muse";
  const museCustomCallItems = new Map();
  let pendingPassthroughEventLine = null;

  // Per-stream decoder with stream:true to correctly handle multi-byte chars split across chunks
  const decoder = new TextDecoder("utf-8", { fatal: false });

  const state = mode === STREAM_MODE.TRANSLATE
    ? { ...initState(sourceFormat), provider, toolNameMap, customToolNames: new Set(customToolNames || []), model, sessionId: credentials?._clientSessionId || null, serverPartsSessionId: credentials?._geminiServerPartsSessionId || null, turnScope: credentials?._geminiTurnScope || null,
        // Which upstream format this stream came from. A response translator can be
        // reached either directly (target === its registered source) or as the second
        // hop of a pivot, and on the terminal null chunk the pivot drops it — so a
        // translator that defers closing events until flush needs to know which case
        // it is in. Absent/undefined means "unknown", i.e. do not defer.
        targetFormat }
    : null;

  let totalContentLength = 0;
  let accumulatedContent = "";
  let accumulatedThinking = "";
  let ttftAt = null;
  let sseLineCount = 0;
  let sseEmittedCount = 0;
  const eventTypeCounts = {};

  // Track Responses API event framing for same-format passthrough (codex)
  let currentOpenAIResponsesEvent = null;
  let openAIResponsesTerminalSeen = false;
  let realResponsesTerminal = false;
  let responsesTrace = null;
  let observedResponsesUsage;
  let rawUsage = null;
  let responsesFailure = null;
  let responsesIncomplete = false;
  let passthroughEventOpen = false;
  let openAIResponsesDoneSent = false;
  let streamDoneSent = false;  // track duplicate [DONE] across transform + flush
  let finalized = false;
  let finalizationPromise = null;
  let completionFlushTimer = null;
  const nativeGeminiCandidates = new Map();
  let nativeGeminiFailureSeen = false;
  let nativeGeminiErrorSeen = false;
  let nativeGeminiError = null;
  let nativeGeminiInvalidResponseSeen = false;
  let nativeGeminiResponseSeen = false;
  let nativeGeminiMultipleCandidatesSeen = false;
  let nativeGeminiAnyFinishSeen = false;
  let nativeGeminiSuccessReported = false;
  let nativeGeminiData = [];
  let nativeGeminiJson = "";
  let translatedStreamFailure = null;

  const nativeGeminiHasIncompleteCandidate = () =>
    observeNativeFinishReason && !nativeGeminiFailureSeen && (
      !observeNativeCandidateIndex && nativeGeminiMultipleCandidatesSeen
        ? !nativeGeminiAnyFinishSeen
        : [...nativeGeminiCandidates.values()].some(finished => !finished)
    );

  const captureNativeGeminiBody = (parsed) => {
    if (!isValidNativeGeminiResponse(parsed, nativeResponseProjection)) {
      // Opaque transport objects may precede a real reply. Preserve their bytes
      // without counting them as response evidence; an opaque-only EOF fails.
      return isValidNativeGeminiResponse(parsed, nativeResponseProjection, true);
    }
    nativeGeminiResponseSeen = true;
    const extracted = extractUsage(parsed);
    if (extracted) {
      usage = mergeUsage(usage, extracted);
      rawUsage = mergeUsage(rawUsage, extracted);
      if (state) state.usage = mergeUsage(state.usage, extracted);
    }
    const response = parsed.response || parsed;
    if (parsed.error || response.error) {
      nativeGeminiFailureSeen = true;
      nativeGeminiErrorSeen = true;
      const error = parsed.error || response.error;
      nativeGeminiError = {
        status: Number.isInteger(error.code) && error.code >= HTTP_STATUS.BAD_REQUEST && error.code <= 599
          ? error.code : HTTP_STATUS.BAD_GATEWAY,
        error: typeof error.message === "string" ? error.message : "Upstream Gemini stream failed",
      };
    }
    if (response.promptFeedback?.blockReason) {
      nativeGeminiFailureSeen = true;
    }
    const candidates = Array.isArray(response.candidates) ? response.candidates : [];
    if (candidates.length > 1) nativeGeminiMultipleCandidatesSeen = true;
    for (const [position, candidate] of candidates.entries()) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const finished = typeof candidate.finishReason === "string"
        && candidate.finishReason.length > 0 && candidate.finishReason !== GEMINI_FINISH.UNSPECIFIED;
      if (finished) {
        nativeGeminiAnyFinishSeen = true;
      }
      const index = candidate.index ?? position;
      nativeGeminiCandidates.set(index, nativeGeminiCandidates.get(index) || finished);
    }
    const parts = candidates[0]?.content?.parts;
    for (const part of Array.isArray(parts) ? parts : []) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      if (typeof part.text !== "string") continue;
      totalContentLength += part.text.length;
      if (part.thought === true) accumulatedThinking += part.text;
      else accumulatedContent += part.text;
    }
    return true;
  };
  const captureNativeGeminiLine = (line) => {
    if (line.startsWith("data:")) {
      nativeGeminiData.push(line.slice(5).replace(/^ /, "").replace(/\r$/, ""));
      return;
    }
    if (line.trim() || !nativeGeminiData.length) return;
    const payload = nativeGeminiData.join("\n");
    nativeGeminiData = [];
    if (payload.trim() === SSE_DONE_PAYLOAD) return;
    let parsed;
    try { parsed = JSON.parse(payload); }
    catch {
      nativeGeminiInvalidResponseSeen = true;
      return;
    }
    if (!captureNativeGeminiBody(parsed)) nativeGeminiInvalidResponseSeen = true;
  };

  const reportNativeGeminiSuccess = () => {
    if (!onNativeResponseSuccess || nativeGeminiSuccessReported) return;
    nativeGeminiSuccessReported = true;
    return Promise.resolve().then(onNativeResponseSuccess).catch(err => {
      console.error("[ChatCore] onRequestSuccess failed:", err?.message || err);
    });
  };

  const trackResponsesEvent = (eventName, chunk, missingTerminal = false) => {
    const name = getOpenAIResponsesEventName(eventName, chunk);
    if (responsesTrace && !missingTerminal) {
      responsesTrace.event(name);
      const reported = chunk?.response?.usage ?? chunk?.usage;
      if (reported && typeof reported === "object") observedResponsesUsage = reported;
    }
    const status = chunk?.response?.status ?? chunk?.status;
    if (name === RESPONSES_EVENT.INCOMPLETE || status === RESPONSES_STATUS.INCOMPLETE) responsesIncomplete = true;
    const upstreamError = chunk?.response?.error || chunk?.error;
    if (missingTerminal || upstreamError || name === RESPONSES_EVENT.FAILED || name === "error"
        || chunk?.type === RESPONSES_EVENT.FAILED || chunk?.type === "error" || status === RESPONSES_STATUS.FAILED) {
      responsesFailure ??= {
        status: missingTerminal ? HTTP_STATUS.BAD_GATEWAY : responsesFailureStatus(upstreamError || chunk),
        error: missingTerminal ? "responses_missing_terminal" : "responses_upstream_failure",
        requestScoped: true,
      };
    }
    const terminal = !!responsesFailure || responsesIncomplete || isOpenAIResponsesTerminalEvent(name, chunk);
    if (terminal) {
      openAIResponsesTerminalSeen = true;
      if (!missingTerminal) realResponsesTerminal = true;
    }
    if (name === RESPONSES_EVENT.OUTPUT_TEXT_DELTA && typeof chunk?.delta === "string") {
      totalContentLength += chunk.delta.length;
      accumulatedContent += chunk.delta;
    }
    return terminal;
  };

  const emitMissingResponsesTerminal = (controller) => {
    if (!observesResponses || openAIResponsesTerminalSeen) return;
    trackResponsesEvent(RESPONSES_EVENT.FAILED, null, true);
    const failedOutput = (passthroughEventOpen ? "\n" : "") + formatIncompleteOpenAIResponsesStreamFailure();
    reqLogger?.appendConvertedChunk?.(failedOutput);
    controller.enqueue(sharedEncoder.encode(failedOutput));
    sseEmittedCount++;
  };

  // Lane quirk: upstream streams thinking under the OpenRouter aliases
  // (`reasoning` / `reasoning_details[]`) instead of reasoning_content — OpenCode
  // Free's MiMo route does. Lift it on every passthrough delta so OpenAI-shaped
  // clients, the thinking accumulation below and usage accounting see the text.
  const liftAliases = mode === STREAM_MODE.PASSTHROUGH && !!PROVIDERS[provider]?.quirks?.reasoningAliasFields;

  // Usage/logging tail, callable from transform() as well as flush(): a client that
  // closes right after the terminal event cancels the reader, and flush() never runs.
  const finalizeStream = (interruption = null) => {
    if (completionFlushTimer) { clearTimeout(completionFlushTimer); completionFlushTimer = null; }
    if (finalized) return finalizationPromise;
    finalized = true;
    onTerminal?.();

    const isPassthrough = mode === STREAM_MODE.PASSTHROUGH;
    // Prefer upstream-extracted usage over state.usage, which translators may
    // rewrite into the client wire shape (inclusive Gemini completion or Claude
    // without reasoning_tokens). Fall back to state.usage for translators like
    // Kiro that emit usage only inside the response translator.
    let finalUsage = isPassthrough ? usage : (hasValidUsage(rawUsage) ? rawUsage : state?.usage);
    const observesNativeGemini = nativeGeminiPassthrough || observeNativeGeminiTransform || transformNativeGeminiJson;
    const nativeFailure = observesNativeGemini
      ? nativeGeminiError || interruption || (
        nativeGeminiInvalidResponseSeen || !nativeGeminiResponseSeen || nativeGeminiHasIncompleteCandidate()
          ? { status: HTTP_STATUS.BAD_GATEWAY, error: "Upstream Gemini stream ended with invalid or incomplete response data" }
          : null)
      : null;
    if (observesResponses && !openAIResponsesTerminalSeen) trackResponsesEvent(RESPONSES_EVENT.FAILED, null, true);
    const failure = nativeFailure || translatedStreamFailure || (observesResponses
      ? (interruption && !realResponsesTerminal ? {
        status: interruption.status, error: "responses_missing_terminal",
        clientCancelled: interruption.clientCancelled, requestScoped: true,
      } : responsesFailure)
      : null);

    responsesTrace?.finish({
      status: failure?.status ?? HTTP_STATUS.OK,
      cause: realResponsesTerminal
        ? (responsesFailure ? "response_failed" : responsesIncomplete ? "response_incomplete" : "response_completed")
        : interruption?.cause ?? "upstream_eof",
      missingTerminal: !realResponsesTerminal,
      usage: observedResponsesUsage,
      defer: true,
    });

    if (observesResponses && failure) {
      finalUsage = null;
    } else if (!responsesIncomplete && !hasValidUsage(finalUsage) && totalContentLength > 0) {
      finalUsage = estimateUsage(body, totalContentLength, isPassthrough ? FORMATS.OPENAI : sourceFormat);
      if (isPassthrough) usage = finalUsage; else state.usage = finalUsage;
    }

    if (failure) {
      appendRequestLog({ model, provider, connectionId, tokens: finalUsage,
        status: `${failure.status} ERROR` }).catch(() => { });
    } else if (responsesIncomplete) {
      appendRequestLog({ model, provider, connectionId, tokens: finalUsage,
        status: "200 INCOMPLETE" }).catch(() => { });
    } else if (hasValidUsage(finalUsage)) {
      logUsage(isPassthrough ? provider : (state?.provider || targetFormat), finalUsage, model, connectionId, apiKey);
    } else {
      appendRequestLog({ model, provider, connectionId, tokens: null, status: "200 OK" }).catch(() => { });
    }

    finalizationPromise = onStreamComplete
      ? Promise.resolve().then(() => onStreamComplete({
        content: accumulatedContent,
        thinking: accumulatedThinking,
        ...(failure ? { error: failure } : {}),
        ...(!failure && responsesIncomplete ? { incomplete: true } : {}),
      }, finalUsage, ttftAt))
      : Promise.resolve();
    return finalizationPromise;
  };

  // Emit the deferred response.completed now — at [DONE], or when the watchdog
  // below gives up on a usage trailer that never arrives.
  const flushPendingCompletion = (controller) => {
    const completed = translateResponse(targetFormat, sourceFormat, null, state);
    for (const item of completed || []) {
      if (item === null || item === undefined) continue;
      const output = formatSSE(item, sourceFormat);
      reqLogger?.appendConvertedChunk?.(output);
      controller.enqueue(sharedEncoder.encode(output));
      sseEmittedCount++;
    }
    finalizeStream();
  };

  const resultStream = new TransformStream({
    transform(chunk, controller) {
      if (!ttftAt) ttftAt = Date.now();
      const text = decoder.decode(chunk, { stream: true });
      reqLogger?.appendProviderChunk?.(text);
      if (transformNativeGeminiJson) {
        nativeGeminiJson += text;
        return;
      }
      let parserText = text;
      if ((nativeGeminiPassthrough || observeNativeGeminiTransform) && !nativeJson
          && parserText.length > 0) {
        // Native Gemini events may also end with a bare CR; normalize only the
        // parser text so forwarded bytes and decoded payloads stay untouched.
        if (pendingTrailingCr && parserText.startsWith("\n")) {
          parserText = parserText.slice(1);
        }
        pendingTrailingCr = text.endsWith("\r");
        parserText = parserText.replace(/\r\n|\r/g, "\n");
      }
      buffer += parserText;

      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      if (nativeGeminiPassthrough) {
        if (nativeJson) { nativeGeminiJson += text; buffer = ""; }
        else for (const line of lines) captureNativeGeminiLine(line);
        // Accounting observes complete lines; the client receives original
        // bytes, including fragmented UTF-8, tool calls and usage-only trailers.
        reqLogger?.appendConvertedChunk?.(text);
        if (nativeJson) {
          if (!toolNameMap?.size) controller.enqueue(chunk);
          return;
        }
        if (toolNameMap?.size) {
          let restored = "";
          for (const line of lines) {
            if (line !== "") { nativeSseEvent.push(line); continue; }
            restored += (nativeSseEvent.length ? restoreSseEvent(nativeSseEvent, toolNameMap) + "\n" : "") + "\n";
            nativeSseEvent = [];
          }
          if (restored) controller.enqueue(sharedEncoder.encode(restored));
          return;
        }
        nativeForwardedUnterminated = !text.endsWith("\n");
        controller.enqueue(chunk);
        return;
      }

      for (const line of lines) {
        if (observeNativeGeminiTransform) captureNativeGeminiLine(line);
        const trimmed = line.trim();
        if (isDebugEnabled && trimmed) {
          sseLineCount++;
          if (trimmed.startsWith("event:")) {
            const evt = trimmed.slice(6).trim();
            eventTypeCounts[evt] = (eventTypeCounts[evt] || 0) + 1;
          }
        }

        // Capture Responses API event name to preserve framing in same-format passthrough
        if (observesResponses || (mode === STREAM_MODE.TRANSLATE && targetFormat === FORMATS.OPENAI_RESPONSES)) {
          if (trimmed.startsWith("event:")) currentOpenAIResponsesEvent = trimmed.slice(6).trim();
          else if (!trimmed) currentOpenAIResponsesEvent = null;
        }

        // Passthrough mode: normalize and forward
        if (mode === STREAM_MODE.PASSTHROUGH) {
          if (passthroughCustomToolNames?.size && trimmed.startsWith("event:")) {
            if (pendingPassthroughEventLine !== null) {
              const held = pendingPassthroughEventLine + "\n";
              reqLogger?.appendConvertedChunk?.(held);
              controller.enqueue(sharedEncoder.encode(held));
            }
            pendingPassthroughEventLine = line;
            continue;
          }
          let output;
          let injectedUsage = false;
          let responsesTerminal = false;
          let customConverted = false;
          let museArgumentsNormalized = false;

          // Upstream already sent the sentinel; flush() must not append a second one.
          if (trimmed.startsWith("data:") && trimmed.slice(5).trim() === "[DONE]") {
            emitMissingResponsesTerminal(controller);
            streamDoneSent = true;
            onTerminal?.();
          }

          if (trimmed.startsWith("data:") && trimmed.slice(5).trim() !== "[DONE]") {
            try {
              let parsed = JSON.parse(trimmed.slice(5).trim());

              const idFixed = fixInvalidId(parsed);

              // A fragment that opens a new tool-call index without an id breaks
              // strict OpenAI-compatible clients. Mint/reuse one before the
              // chunk reaches the client.
              const toolCallIdFixed = ensureStreamToolCallIds(parsed, seenToolCallIds);

              if (musePassthrough) {
                if (parsed?.type === "response.subscription_usage" && parsed?.subscription && typeof parsed.subscription === "object") {
                  recordMuseSubscriptionUsage(connectionId, parsed.subscription);
                }
                restoreMuseNamespaceCalls(parsed, toolNameMap);
                const normalized = normalizeMuseFunctionCallArguments(parsed);
                if (normalized !== parsed) {
                  parsed = normalized;
                  museArgumentsNormalized = true;
                }
              }

              // Converted Muse custom calls: argument deltas are buffered
              // (event dropped together with its held `event:` line), and a
              // completed call is emitted as custom_tool_call_input events.
              if (passthroughCustomToolNames?.size) {
                const convertedEvents = convertMuseCustomStreamEvent(parsed, passthroughCustomToolNames, museCustomCallItems);
                if (convertedEvents.length === 0) {
                  pendingPassthroughEventLine = null;
                  continue;
                }
                if (convertedEvents.length > 1) {
                  const hadEventLine = pendingPassthroughEventLine !== null;
                  pendingPassthroughEventLine = null;
                  for (const convertedEvent of convertedEvents) {
                    const restoredEvent = toolNameMap?.size ? restoreToolNames(convertedEvent, toolNameMap) : convertedEvent;
                    const framed = `${hadEventLine ? `event: ${restoredEvent.type}\n` : ""}data: ${JSON.stringify(restoredEvent)}\n\n`;
                    reqLogger?.appendConvertedChunk?.(framed);
                    controller.enqueue(sharedEncoder.encode(framed));
                  }
                  continue;
                }
                if (convertedEvents[0] !== parsed) {
                  parsed = convertedEvents[0];
                  customConverted = true;
                }
              }

              // The fingerprint pass renames a colliding caller tool to an alias
              // (read -> read_client). On this path nothing restored it, so the
              // client received a call to a tool it never declared and answered
              // "Model tried to call unavailable tool 'read_client'" (#4986).
              let toolNameRestored = false;
              if (toolNameMap?.size) {
                const restored = restoreToolNames(parsed, toolNameMap);
                if (restored !== parsed) {
                  parsed = restored;
                  toolNameRestored = true;
                }
              }

              // Ensure OpenAI-required fields are present on streaming chunks (Letta compat)
              let fieldsInjected = false;
              if (parsed.choices !== undefined) {
                if (!parsed.object) { parsed.object = "chat.completion.chunk"; fieldsInjected = true; }
                if (!parsed.created) { parsed.created = Math.floor(Date.now() / 1000); fieldsInjected = true; }
              }

              // Strip Azure-specific non-standard fields from streaming chunks
              if (parsed.prompt_filter_results !== undefined) {
                delete parsed.prompt_filter_results;
                fieldsInjected = true;
              }
              if (parsed?.choices) {
                for (const choice of parsed.choices) {
                  if (choice.content_filter_results !== undefined) {
                    delete choice.content_filter_results;
                    fieldsInjected = true;
                  }
                }
              }

              // Alias lanes: expose thinking as reasoning_content (additive) before
              // the valuable-content check, so reasoning-only chunks survive.
              if (liftAliases && parsed?.choices) {
                for (const choice of parsed.choices) {
                  if (choice?.delta) {
                    const lifted = liftReasoningAliases(choice.delta);
                    if (lifted !== choice.delta) {
                      choice.delta = lifted;
                      fieldsInjected = true;
                    }
                  }
                }
              }

              // Strip empty tool_calls arrays that break AI SDK reasoning tracking.
              // Some providers (e.g. CodeBuddy CN) include `"tool_calls": []` in
              // every streaming delta. @ai-sdk/openai-compatible checks
              // `delta.tool_calls != null` — an empty array passes this check,
              // causing premature `reasoning-end` on every chunk.
              if (parsed?.choices) {
                for (const choice of parsed.choices) {
                  if (choice.delta?.tool_calls && Array.isArray(choice.delta.tool_calls) && choice.delta.tool_calls.length === 0) {
                    delete choice.delta.tool_calls;
                    fieldsInjected = true;
                  }
                }
              }

              if (!hasValuableContent(parsed, FORMATS.OPENAI)) {
                if (musePassthrough && parsed?.type === "response.subscription_usage" && parsed?.subscription && typeof parsed.subscription === "object") {
                  // Forward subscription_usage untouched for Muse CLI clients.
                  const eventLine = pendingPassthroughEventLine !== null ? pendingPassthroughEventLine + "\n" : "";
                  pendingPassthroughEventLine = null;
                  const framed = `${eventLine}data: ${JSON.stringify(parsed)}\n\n`;
                  reqLogger?.appendConvertedChunk?.(framed);
                  controller.enqueue(sharedEncoder.encode(framed));
                  continue;
                }
                pendingPassthroughEventLine = null;
                continue;
              }

              const delta = parsed.choices?.[0]?.delta;
              const content = delta?.content;
              const reasoning = delta?.reasoning_content;
              if (content && typeof content === "string") {
                totalContentLength += content.length;
                accumulatedContent += content;
              }
              if (reasoning && typeof reasoning === "string") {
                totalContentLength += reasoning.length;
                accumulatedThinking += reasoning;
              }

              const extracted = extractUsage(parsed);
              if (extracted) {
                usage = mergeUsage(usage, extracted);
              }

              if (parsed?.type === CLAUDE_MESSAGE_STOP) onTerminal?.();
              responsesTerminal = observesResponses
                ? trackResponsesEvent(currentOpenAIResponsesEvent, parsed)
                : isOpenAIResponsesTerminalEvent(currentOpenAIResponsesEvent, parsed);
              currentOpenAIResponsesEvent = null;

              const isFinishChunk = parsed.choices?.[0]?.finish_reason;
              if (isFinishChunk && !hasValidUsage(parsed.usage)) {
                const estimated = estimateUsage(body, totalContentLength, FORMATS.OPENAI);
                parsed.usage = filterUsageForFormat(estimated, FORMATS.OPENAI);
                output = `data: ${JSON.stringify(parsed)}\n`;
                usage = estimated;
                injectedUsage = true;
              } else if (isFinishChunk && usage) {
                const buffered = addBufferToUsage(usage);
                parsed.usage = filterUsageForFormat(buffered, FORMATS.OPENAI);
                output = `data: ${JSON.stringify(parsed)}\n`;
                injectedUsage = true;
              } else if (idFixed || fieldsInjected || toolCallIdFixed || toolNameRestored || customConverted || museArgumentsNormalized) {
                output = `data: ${JSON.stringify(parsed)}\n`;
                injectedUsage = true;
              }
            } catch {
              // Skip non-JSON data lines silently — don't forward garbage to clients.
              // Upstream providers sometimes return plain-text errors (HTML, rate-limit
              // messages) in the SSE stream that would break downstream JSON decoders.
              pendingPassthroughEventLine = null;
              continue;
            }
          }

          if (!injectedUsage) {
            if (line.startsWith("data:") && !line.startsWith("data: ")) {
              output = "data: " + line.slice(5) + "\n";
            } else {
              output = line + "\n";
            }
          }

          if (pendingPassthroughEventLine !== null) {
            const eventLine = pendingPassthroughEventLine + "\n";
            pendingPassthroughEventLine = null;
            reqLogger?.appendConvertedChunk?.(eventLine);
            controller.enqueue(sharedEncoder.encode(eventLine));
          }
          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          if (observesResponses) passthroughEventOpen = !!trimmed;
          // Responses clients (codex CLI) close on response.completed instead of [DONE]
          if (responsesTerminal) finalizeStream();
          continue;
        }

        // Translate mode
        if (!trimmed) continue;

        let parsed = parseSSELine(trimmed, targetFormat);
        if (!parsed) continue;
        if (provider === "muse") {
          if (parsed?.type === "response.subscription_usage" && parsed?.subscription && typeof parsed.subscription === "object") {
            recordMuseSubscriptionUsage(connectionId, parsed.subscription);
          }
          parsed = normalizeMuseFunctionCallArguments(parsed);
        }

        // Responses API same-format passthrough: preserve event framing + track terminal state
        const isOpenAIResponsesStream = targetFormat === FORMATS.OPENAI_RESPONSES;
        const keepsOpenAIResponsesFormat = isOpenAIResponsesStream && sourceFormat === FORMATS.OPENAI_RESPONSES;
        const openAIResponsesEventName = isOpenAIResponsesStream
          ? getOpenAIResponsesEventName(currentOpenAIResponsesEvent, parsed)
          : null;

        if (keepsOpenAIResponsesFormat) {
          trackResponsesEvent(openAIResponsesEventName, parsed);
        } else if (isOpenAIResponsesStream && isOpenAIResponsesTerminalEvent(openAIResponsesEventName, parsed)) {
          openAIResponsesTerminalSeen = true;
        }

        // Stop the activity indicator without closing the transport or finalizing usage early.
        if (parsed.done || parsed.type === CLAUDE_MESSAGE_STOP || openAIResponsesTerminalSeen) onTerminal?.();

        // For Ollama: done=true is the final chunk with finish_reason/usage, must translate
        // For other formats: done=true is the [DONE] sentinel, skip
        if (parsed && parsed.done && targetFormat !== FORMATS.OLLAMA) {
          // A direct Chat-to-Responses translation can defer response.completed
          // while waiting for a usage trailer. [DONE] ends that opportunity even
          // if the upstream keeps the HTTP connection open, so finish now.
          if (targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.OPENAI_RESPONSES &&
              state.completionPending && !state.completedSent) {
            flushPendingCompletion(controller);
          }

          // Synthesize response.failed if the Responses stream never sent a terminal event
          if (keepsOpenAIResponsesFormat) emitMissingResponsesTerminal(controller);

          if (keepsOpenAIResponsesFormat && !streamDoneSent) {
            const doneOutput = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(doneOutput);
            controller.enqueue(sharedEncoder.encode(doneOutput));
          }
          streamDoneSent = true;
          if (keepsOpenAIResponsesFormat) openAIResponsesDoneSent = true;
          continue;
        }

        // Claude format - content
        if (parsed.delta?.text) {
          totalContentLength += parsed.delta.text.length;
          accumulatedContent += parsed.delta.text;
        }
        // Claude format - thinking
        if (parsed.delta?.thinking) {
          totalContentLength += parsed.delta.thinking.length;
          accumulatedThinking += parsed.delta.thinking;
        }
        
        // OpenAI format - content
        if (parsed.choices?.[0]?.delta?.content) {
          totalContentLength += parsed.choices[0].delta.content.length;
          accumulatedContent += parsed.choices[0].delta.content;
        }
        // OpenAI format - reasoning
        if (parsed.choices?.[0]?.delta?.reasoning_content) {
          totalContentLength += parsed.choices[0].delta.reasoning_content.length;
          accumulatedThinking += parsed.choices[0].delta.reasoning_content;
        }
        
        // Gemini format
        if (parsed.candidates?.[0]?.content?.parts) {
          for (const part of parsed.candidates[0].content.parts) {
            if (part.text && typeof part.text === "string") {
              totalContentLength += part.text.length;
              // Check if this is thinking content
              if (part.thought === true) {
                accumulatedThinking += part.text;
              } else {
                accumulatedContent += part.text;
              }
            }
          }
        }

        // Extract usage
        const extracted = extractUsage(parsed);
        if (extracted) {
          rawUsage = mergeUsage(rawUsage, extracted);
          state.usage = mergeUsage(state.usage, extracted); // Keep original usage for logging
        }

        // Responses same-format passthrough: re-emit with original event framing
        if (keepsOpenAIResponsesFormat && openAIResponsesEventName) {
          const output = formatSSE({ event: openAIResponsesEventName, data: restoreToolNames(parsed, state.toolNameMap) }, sourceFormat);
          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          currentOpenAIResponsesEvent = null;
          sseEmittedCount++;
          // Responses clients (codex) close on response.completed instead of [DONE]
          if (openAIResponsesTerminalSeen) finalizeStream();
          continue;
        }

        currentOpenAIResponsesEvent = null;

        // Propagate mid-stream Gemini error objects on translated streams instead
        // of letting geminiToOpenAIResponse drop them and close with a clean EOF/[DONE].
        if (!observeNativeGeminiTransform && !nativeGeminiPassthrough && NATIVE_GEMINI_FORMATS.includes(targetFormat)) {
          const geminiErr = parsed.error || parsed.response?.error;
          if (geminiErr) {
            const rawCode = Number(geminiErr.code);
            const status = Number.isInteger(rawCode) && rawCode >= HTTP_STATUS.BAD_REQUEST && rawCode <= 599
              ? rawCode : HTTP_STATUS.BAD_GATEWAY;
            const message = typeof geminiErr.message === "string" ? geminiErr.message : "Upstream Gemini stream failed";
            translatedStreamFailure = { status, error: message };
            const failureBytes = buildStreamErrorBytes(status, message, sourceFormat);
            reqLogger?.appendConvertedChunk?.(decoder.decode(failureBytes));
            controller.enqueue(failureBytes);
            streamDoneSent = true;
            sseEmittedCount++;
            onTerminal?.();
            finalizeStream();
            continue;
          }
        }
        if (translatedStreamFailure) continue;

        // Translate: targetFormat -> openai -> sourceFormat
        const translated = translateResponse(targetFormat, sourceFormat, parsed, state);

        // Log OpenAI intermediate chunks (if available)
        if (translated?._openaiIntermediate) {
          for (const item of translated._openaiIntermediate) {
            const openaiOutput = formatSSE(item, FORMATS.OPENAI);
            reqLogger?.appendOpenAIChunk?.(openaiOutput);
          }
        }

        if (translated?.length > 0) {
          for (const item of translated) {
            if (item === null || item === undefined) continue;
            // Filter empty chunks
            if (!hasValuableContent(item, sourceFormat)) {
              continue; // Skip this empty chunk
            }

            // Inject estimated usage if finish chunk has no valid usage
            const isFinishChunk = item.type === "message_delta" || item.choices?.[0]?.finish_reason;
            if (state.finishReason && isFinishChunk && !hasValidUsage(item.usage) && totalContentLength > 0) {
              const estimated = estimateUsage(body, totalContentLength, sourceFormat);
              item.usage = filterUsageForFormat(estimated, sourceFormat); // Filter + already has buffer
              state.usage = estimated;
            } else if (state.finishReason && isFinishChunk && state.usage) {
              // Add buffer and filter usage for client (but keep original in state.usage for logging)
              const buffered = addBufferToUsage(state.usage);
              item.usage = filterUsageForFormat(buffered, sourceFormat);
            }

            const output = formatSSE(item, sourceFormat);
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
            if (item.type === CLAUDE_MESSAGE_STOP ||
                (sourceFormat === FORMATS.OPENAI_RESPONSES && isOpenAIResponsesTerminalEvent(item.event, item.data ?? item))) {
              onTerminal?.();
            }
            sseEmittedCount++;
          }
        }

        // The completion deferral can outlive the upstream: a broken chat upstream
        // may stall after finish_reason with no usage trailer and no [DONE], holding
        // the connection open. Bound the wait so the client still gets a terminal event.
        if (targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.OPENAI_RESPONSES &&
            state?.completionPending && !state?.completedSent && !completionFlushTimer) {
          completionFlushTimer = setTimeout(() => {
            completionFlushTimer = null;
            if (state?.completedSent) return;
            try { flushPendingCompletion(controller); } catch { /* controller already closed */ }
          }, PENDING_COMPLETION_FLUSH_MS);
        }
      }
    },

    async flush(controller) {
      const evtSummary = Object.entries(eventTypeCounts).map(([k, v]) => `${k}=${v}`).join(",") || "none";
      dbg("SSE", `flush | provider=${provider} | model=${model} | recvLines=${sseLineCount} | emitted=${sseEmittedCount} | events=[${evtSummary}]`);
      try {
        const remaining = decoder.decode();
        if (transformNativeGeminiJson) {
          nativeGeminiJson += remaining;
          let nativeResponse;
          try { nativeResponse = JSON.parse(nativeGeminiJson); }
          catch {
            await finalizeStream();
            controller.error(new Error("Upstream Gemini JSON stream ended with invalid or incomplete JSON"));
            return;
          }
          const responses = Array.isArray(nativeResponse) ? nativeResponse : [nativeResponse];
          if (!responses.length) nativeGeminiInvalidResponseSeen = true;
          else for (const response of responses) {
            if (!captureNativeGeminiBody(response)) nativeGeminiInvalidResponseSeen = true;
          }
          if (nativeGeminiInvalidResponseSeen || !nativeGeminiResponseSeen) {
            await finalizeStream();
            controller.error(new Error("Upstream Gemini JSON stream returned no valid response"));
            return;
          }
          if (nativeGeminiHasIncompleteCandidate()) {
            await finalizeStream();
            controller.error(new Error("Upstream Gemini JSON stream ended before a candidate finished"));
            return;
          }
          const translated = translateResponse(targetFormat, sourceFormat, nativeResponse, state);
          if (!Array.isArray(translated) || translated.length !== 1 || translated[0] == null) {
            nativeGeminiInvalidResponseSeen = true;
            await finalizeStream();
            controller.error(new Error("Upstream Gemini JSON stream returned no valid response"));
            return;
          }
          const output = JSON.stringify(translated[0]);
          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          sseEmittedCount++;
          if (!nativeGeminiErrorSeen) await reportNativeGeminiSuccess();
          await finalizeStream();
          return;
        }
        if (remaining) {
          let tail = remaining;
          if ((nativeGeminiPassthrough || observeNativeGeminiTransform) && !nativeJson) {
            if (pendingTrailingCr && tail.startsWith("\n")) tail = tail.slice(1);
            tail = tail.replace(/\r\n|\r/g, "\n");
          }
          buffer += tail;
        }

        if (observeNativeGeminiTransform) {
          if (buffer.trim()) captureNativeGeminiLine(buffer);
          captureNativeGeminiLine("");
        }

        if (mode === STREAM_MODE.PASSTHROUGH) {
          if (nativeGeminiPassthrough) {
            if (nativeJson) {
              nativeGeminiJson += remaining;
              let nativeResponse;
              try { nativeResponse = JSON.parse(nativeGeminiJson); }
              catch {
                await finalizeStream();
                controller.error(new Error("Upstream Gemini JSON stream ended with invalid or incomplete JSON"));
                return;
              }
              const responses = Array.isArray(nativeResponse) ? nativeResponse : [nativeResponse];
              if (!responses.length) nativeGeminiInvalidResponseSeen = true;
              else for (const response of responses) {
                if (!captureNativeGeminiBody(response)) nativeGeminiInvalidResponseSeen = true;
              }
            } else {
              if (buffer.trim()) captureNativeGeminiLine(buffer);
              captureNativeGeminiLine("");
            }
            if (nativeGeminiInvalidResponseSeen || !nativeGeminiResponseSeen) {
              if (nativeJson) {
                await finalizeStream();
                controller.error(new Error("Upstream Gemini JSON stream returned no valid response"));
                return;
              }
              const message = nativeGeminiInvalidResponseSeen
                ? "Upstream Gemini stream contained invalid response data"
                : "Upstream Gemini stream returned no valid response";
              const failure = buildStreamErrorBytes(HTTP_STATUS.BAD_GATEWAY, message, sourceFormat);
              reqLogger?.appendConvertedChunk?.(decoder.decode(failure));
              if (nativeForwardedUnterminated) controller.enqueue(sharedEncoder.encode("\n\n"));
              controller.enqueue(failure);
            } else if (nativeGeminiHasIncompleteCandidate()) {
              if (nativeJson) {
                await finalizeStream();
                controller.error(new Error("Upstream Gemini JSON stream ended before a candidate finished"));
                return;
              }
              const failure = buildStreamErrorBytes(HTTP_STATUS.BAD_GATEWAY, "Upstream Gemini stream ended before a candidate finished", sourceFormat);
              reqLogger?.appendConvertedChunk?.(decoder.decode(failure));
              if (nativeForwardedUnterminated) controller.enqueue(sharedEncoder.encode("\n\n"));
              controller.enqueue(failure);
            } else {
              if (toolNameMap?.size) {
                const sseEvent = buffer
                  ? restoreSseEvent([...nativeSseEvent, buffer], toolNameMap)
                  : nativeSseEvent.length ? restoreSseEvent(nativeSseEvent, toolNameMap) : "";
                const tail = nativeJson
                  ? JSON.stringify(restoreToolNames(JSON.parse(nativeGeminiJson), toolNameMap))
                  : sseEvent ? sseEvent + "\n\n" : "";
                if (tail) {
                  reqLogger?.appendConvertedChunk?.(tail);
                  controller.enqueue(sharedEncoder.encode(tail));
                }
              }
              if (!nativeGeminiErrorSeen) await reportNativeGeminiSuccess();
            }
            await finalizeStream();
            return;
          }
          // An unterminated trailing "data: [DONE]" is the upstream sentinel: don't
          // forward it raw (it would glue onto the properly framed one appended
          // below, #5592).
          const tail = buffer.trim();
          const tailIsDone = tail.startsWith("data:") && tail.slice(5).trim() === "[DONE]";
          if (!tailIsDone && buffer) {
            let output = buffer;
            if (observesResponses && tail.startsWith("data:")) {
              const parsed = parseSSELine(tail, FORMATS.OPENAI_RESPONSES);
              if (parsed) {
                trackResponsesEvent(currentOpenAIResponsesEvent, parsed);
                const extracted = extractUsage(parsed);
                if (extracted) usage = mergeUsage(usage, extracted);
              }
            }
            if (buffer.startsWith("data:") && !buffer.startsWith("data: ")) {
              output = "data: " + buffer.slice(5);
            }
            output = restoreSseEvent([output], toolNameMap);
            if (!output.endsWith("\n")) output += "\n\n";
            if (pendingPassthroughEventLine !== null) {
              controller.enqueue(sharedEncoder.encode(pendingPassthroughEventLine + "\n"));
              pendingPassthroughEventLine = null;
            }
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
            if (observesResponses) passthroughEventOpen = false;
          }
          emitMissingResponsesTerminal(controller);

          // IMPORTANT: In passthrough mode we still must terminate the SSE stream.
          // Some clients (e.g. OpenClaw) expect the OpenAI-style sentinel:
          //   data: [DONE]\n\n
          // Without it they can hang until timeout and trigger failover.
          // Native Gemini passthrough returns from its dedicated branch above, so this
          // generic branch already serves a protocol whose clients use the sentinel.
          if (!streamDoneSent) {
            const doneOutput = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(doneOutput);
            controller.enqueue(sharedEncoder.encode(doneOutput));
          }

          await finalizeStream();
          return;
        }

        if (buffer.trim()) {
          // Same parse as the transform loop: without targetFormat this only
          // accepts "data: " lines, so an NDJSON provider (Ollama) lost whatever
          // arrived without its closing newline.
          const parsed = parseSSELine(buffer.trim(), targetFormat);
          // parseSSELine turns the SSE sentinel "data: [DONE]" into { done: true },
          // which must not be translated. An Ollama chunk also carries done:true,
          // but it is the real final chunk — it holds finish_reason and the token
          // counts — so it has to go through.
          const isDoneSentinel = parsed?.done && targetFormat !== FORMATS.OLLAMA;
          if (parsed && !isDoneSentinel) {
            // Same accumulation the transform loop does, so finalizeStream() can
            // log a tail chunk's tokens instead of falling back to null.
            const extracted = extractUsage(parsed);
            if (extracted) {
              rawUsage = mergeUsage(rawUsage, extracted);
              state.usage = mergeUsage(state.usage, extracted);
            }

            const eventName = observesResponses ? getOpenAIResponsesEventName(currentOpenAIResponsesEvent, parsed) : null;
            if (observesResponses) trackResponsesEvent(eventName, parsed);
            const geminiErr = !observeNativeGeminiTransform && !nativeGeminiPassthrough && NATIVE_GEMINI_FORMATS.includes(targetFormat)
              ? (parsed.error || parsed.response?.error)
              : null;
            if (geminiErr) {
              if (!translatedStreamFailure) {
                const rawCode = Number(geminiErr.code);
                const status = Number.isInteger(rawCode) && rawCode >= HTTP_STATUS.BAD_REQUEST && rawCode <= 599
                  ? rawCode : HTTP_STATUS.BAD_GATEWAY;
                const message = typeof geminiErr.message === "string" ? geminiErr.message : "Upstream Gemini stream failed";
                translatedStreamFailure = { status, error: message };
                const failureBytes = buildStreamErrorBytes(status, message, sourceFormat);
                reqLogger?.appendConvertedChunk?.(decoder.decode(failureBytes));
                controller.enqueue(failureBytes);
                streamDoneSent = true;
                sseEmittedCount++;
              }
            } else if (!translatedStreamFailure) {
              const translated = eventName
                ? [{ event: eventName, data: restoreToolNames(parsed, state.toolNameMap) }]
                : translateResponse(targetFormat, sourceFormat, parsed, state);

              if (translated?._openaiIntermediate) {
                for (const item of translated._openaiIntermediate) {
                  const openaiOutput = formatSSE(item, FORMATS.OPENAI);
                  reqLogger?.appendOpenAIChunk?.(openaiOutput);
                }
              }

              if (translated?.length > 0) {
                for (const item of translated) {
                  if (item === null || item === undefined) continue;
                  const output = formatSSE(item, sourceFormat);
                  reqLogger?.appendConvertedChunk?.(output);
                  controller.enqueue(sharedEncoder.encode(output));
                  sseEmittedCount++;
                }
              }
            }
          }
        }

        const flushed = translatedStreamFailure ? null : translateResponse(targetFormat, sourceFormat, null, state);

        if (flushed?._openaiIntermediate) {
          for (const item of flushed._openaiIntermediate) {
            const openaiOutput = formatSSE(item, FORMATS.OPENAI);
            reqLogger?.appendOpenAIChunk?.(openaiOutput);
          }
        }

        if (flushed?.length > 0) {
          for (const item of flushed) {
            if (item === null || item === undefined) continue;
            const output = formatSSE(item, sourceFormat);
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
            sseEmittedCount++;
          }
        }

        // Synthesize response.failed if a Responses passthrough stream never reached a terminal event
        const keepsOpenAIResponsesFormat = observesResponses;
        if (keepsOpenAIResponsesFormat) emitMissingResponsesTerminal(controller);

        if (keepsOpenAIResponsesFormat && !openAIResponsesDoneSent && !streamDoneSent) {
          const doneOutput = "data: [DONE]\n\n";
          reqLogger?.appendConvertedChunk?.(doneOutput);
          controller.enqueue(sharedEncoder.encode(doneOutput));
          openAIResponsesDoneSent = true;
          streamDoneSent = true;
        }

        // A translated stream for an OpenAI Chat client must end with the OpenAI sentinel: the
        // upstream's own [DONE] is consumed above and Gemini/Claude streams have none. Nothing
        // else in this mode emits it, so one is written here.
        if (sourceFormat === FORMATS.OPENAI && sseEmittedCount > 0 && !translatedStreamFailure) {
          const doneOutput = SSE_DONE;
          reqLogger?.appendConvertedChunk?.(doneOutput);
          controller.enqueue(sharedEncoder.encode(doneOutput));
          streamDoneSent = true;
        }

        if (observeNativeGeminiTransform && !nativeGeminiInvalidResponseSeen
            && nativeGeminiResponseSeen && !nativeGeminiErrorSeen
            && !nativeGeminiHasIncompleteCandidate()) await reportNativeGeminiSuccess();

        await finalizeStream();
      } catch (error) {
        console.log("Error in flush:", error);
        if (nativeGeminiPassthrough || observeNativeGeminiTransform || transformNativeGeminiJson) {
          await resultStream.finalizeInterruptedResponse({ status: HTTP_STATUS.BAD_GATEWAY,
            error: "Upstream Gemini stream could not be validated" });
          controller.error(error);
        } else {
          await finalizeStream();
        }
      }
    }
  });
  if (nativeGeminiPassthrough || observeNativeGeminiTransform || transformNativeGeminiJson || observesResponses) {
    // Transport aborts skip flush; share its accounting and awaited completion.
    resultStream.finalizeInterruptedResponse = interruption => finalizeStream(interruption);
  }
  if (observesResponses) {
    resultStream.setTrace = trace => { responsesTrace = trace; };
    resultStream.hasResponsesTerminal = () => realResponsesTerminal;
  }
  return resultStream;
}

export function createSSETransformStreamWithLogger(targetFormat, sourceFormat, provider = null, reqLogger = null, toolNameMap = null, model = null, connectionId = null, body = null, onStreamComplete = null, apiKey = null, customToolNames = null, credentials = null, nativeResponseProjection = null, onNativeResponseSuccess = null, nativeJson = false, onTerminal = null) {
  return createSSEStream({
    mode: STREAM_MODE.TRANSLATE,
    targetFormat,
    sourceFormat,
    provider,
    reqLogger,
    toolNameMap,
    customToolNames,
    model,
    connectionId,
    body,
    onStreamComplete,
    onTerminal,
    apiKey,
    credentials,
    nativeResponseProjection,
    onNativeResponseSuccess,
    nativeJson,
  });
}

export function createPassthroughStreamWithLogger(provider = null, reqLogger = null, model = null, connectionId = null, body = null, onStreamComplete = null, apiKey = null, toolNameMap = null, sourceFormat = FORMATS.OPENAI, nativeJson = false, nativeResponseProjection = null, onNativeResponseSuccess = null, onTerminal = null, customToolNames = null) {
  return createSSEStream({
    mode: STREAM_MODE.PASSTHROUGH,
    sourceFormat,
    nativeJson,
    nativeResponseProjection,
    onNativeResponseSuccess,
    provider,
    reqLogger,
    toolNameMap,
    customToolNames,
    model,
    connectionId,
    body,
    onStreamComplete,
    onTerminal,
    apiKey
  });
}
