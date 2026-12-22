import { FORMATS } from "../../translator/formats.js";
import { needsTranslation } from "../../translator/index.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../utils/stream.js";
import { pipeWithDisconnect } from "../../utils/streamHandler.js";
import { PROVIDERS } from "../../config/providers.js";
import { HTTP_STATUS, STREAM_STALL_TIMEOUT_MS, NATIVE_GEMINI_ERROR_STATUSES, UNEXPECTED_STREAM_BODY_PREFIX_BYTES, UNEXPECTED_STREAM_BODY_PREFIX_TIMEOUT_MS } from "../../config/runtimeConfig.js";
import { buildAbortedResponsesTerminalBytes } from "../../utils/responsesStreamHelpers.js";
import { buildStreamErrorBytes } from "../../utils/streamHelpers.js";
import { buildRequestDetail, extractRequestConfig, saveUsageStats, formatDoneLine } from "./requestDetail.js";
import { saveRequestDetail } from "@/lib/usageDb.js";
import { SSE_HEADERS_CORS as SSE_HEADERS } from "../../utils/sseConstants.js";
import { upstreamResponseHeaders } from "../../utils/upstreamHeaders.js";

// Codex returns Responses API SSE → which client format to translate INTO, by request sourceFormat.
// Gemini-family all map to ANTIGRAVITY decoder; unknown sources fall back to OPENAI.
const CODEX_SOURCE_TO_TARGET = {
  [FORMATS.OPENAI_RESPONSES]: FORMATS.OPENAI_RESPONSES,
  [FORMATS.CLAUDE]: FORMATS.CLAUDE,
  [FORMATS.ANTIGRAVITY]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI_CLI]: FORMATS.ANTIGRAVITY,
};

/**
 * Determine which SSE transform stream to use based on provider/format.
 */
function buildTransformStream({ provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, body, onStreamComplete, onTerminal, onNativeResponseSuccess, apiKey, credentials, nativeJson, nativeResponseProjection }) {
  const isDroidCLI = userAgent?.toLowerCase().includes("droid") || userAgent?.toLowerCase().includes("codex-cli");
  // Responses-API providers (e.g. codex) emit Responses SSE → translate into client format
  const isResponsesProvider = PROVIDERS[provider]?.format === FORMATS.OPENAI_RESPONSES;
  const needsCodexTranslation = isResponsesProvider && targetFormat === FORMATS.OPENAI_RESPONSES && !isDroidCLI;

  if (needsCodexTranslation) {
    const codexTarget = CODEX_SOURCE_TO_TARGET[sourceFormat] || FORMATS.OPENAI;
    return createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, codexTarget, provider, reqLogger, toolNameMap, model, connectionId, body, onStreamComplete, apiKey, customToolNames, credentials, null, null, false, onTerminal);
  }

  if (needsTranslation(targetFormat, sourceFormat)) {
    return createSSETransformStreamWithLogger(
      targetFormat, sourceFormat, provider, reqLogger, toolNameMap, model, connectionId,
      body, onStreamComplete, apiKey, customToolNames, credentials,
      nativeResponseProjection, onNativeResponseSuccess, nativeJson, onTerminal,
    );
  }

  // The passthrough path has no format translation, so the fingerprint's tool
  // rename map (read -> read_client) has to be handed over explicitly —
  // otherwise the client receives a call to a tool it never declared (#4986).
  // Muse custom tools were sent upstream as functions; the passthrough needs
  // their wire names to present the calls back as custom_tool_call items.
  return createPassthroughStreamWithLogger(provider, reqLogger, model, connectionId, body, onStreamComplete, apiKey, toolNameMap, sourceFormat, nativeJson, nativeResponseProjection, onNativeResponseSuccess, onTerminal, provider === "muse" ? customToolNames : null);
}

async function errorPrefix(body) {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let remaining = UNEXPECTED_STREAM_BODY_PREFIX_BYTES;
  let text = "";
  const timer = setTimeout(() => { reader.cancel().catch(() => {}); }, UNEXPECTED_STREAM_BODY_PREFIX_TIMEOUT_MS);
  try {
    while (remaining > 0) {
      const { value, done } = await reader.read();
      if (done) break;
      const prefix = value.subarray(0, remaining);
      text += decoder.decode(prefix, { stream: true });
      remaining -= prefix.byteLength;
    }
    return text + decoder.decode();
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Handle streaming response — pipe provider SSE through transform stream to client.
 */
export async function handleStreamingResponse({ providerResponse, provider, model, sourceFormat, targetFormat, userAgent, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, onTerminal, streamDetailId, pxpipe, reqTag, log, credentials, nativeResponseProjection, streamTrace, preventReplay, stallTimeoutMs = PROVIDERS[provider]?.stallTimeoutMs || STREAM_STALL_TIMEOUT_MS }) {
  // When upstream returns HTML/text instead of SSE (e.g. Cloudflare 5xx error
  // page), piping it through the SSE transform stream causes Next.js
  // "failed to pipe response" and crashes the chat router. Read a bounded prefix,
  // pull a short human-readable message from the <title>, sanitize it, and
  // return a clean JSON error instead. The message is stripped of HTML tags
  // and clamped so untrusted upstream text never reaches the client verbatim
  // (the UI may render error.message as HTML).
  const upstreamContentType = (providerResponse.headers.get('content-type') || '').toLowerCase();
  // Ollama's native streaming protocol is NDJSON, not SSE (verified live:
  // ollama.com/api/chat HTTP 200 application/x-ndjson with healthy token
  // chunks). Only exempt ollama-family providers — other upstreams returning
  // ndjson are still an anomaly and stay blocked like HTML error pages.
  const isOllamaNdjson = upstreamContentType.includes('application/x-ndjson')
    && PROVIDERS[provider]?.format === FORMATS.OLLAMA;
  if (upstreamContentType && !isOllamaNdjson && !upstreamContentType.includes('text/event-stream') && !upstreamContentType.includes('application/json')) {
    const bodyText = await errorPrefix(providerResponse.body).catch(() => "");
    const titleMatch = bodyText.match(/<title>([^<]+)<\/title>/i);
    const sanitizedTitle = (titleMatch?.[1] || '').replace(/<[^>]*>/g, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    const shortMsg = sanitizedTitle || `Upstream returned non-SSE response (${upstreamContentType})`;
    const status = providerResponse.status >= HTTP_STATUS.BAD_REQUEST ? providerResponse.status : HTTP_STATUS.BAD_GATEWAY;
    streamTrace?.finish({ status, cause: "unknown", missingTerminal: true });
    if (log?.errorLine) log.errorLine(reqTag, "✗", `BLOCKED ${status} · ${provider}/${model} · non-SSE (${upstreamContentType})`);
    else console.warn(`[STREAM] ${provider} | ${model} | blocked non-SSE response [${status}]`);
    streamController?.handleError?.(new Error(`upstream non-SSE: ${status}`));
    return {
      success: false,
      status,
      error: shortMsg,
      nativeResponse: sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI,
      response: new Response(JSON.stringify({ error: {
        message: `[${status}]: ${shortMsg}`,
        ...(sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI ? {
          code: status,
          status: NATIVE_GEMINI_ERROR_STATUSES[status] || "INTERNAL",
        } : {}),
      } }), {
        status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...upstreamResponseHeaders(providerResponse.headers), ...(preventReplay && { "x-should-retry": "false" }) },
      }),
    };
  }

  // Ollama gateways can answer /api/chat with OpenAI SSE. The native NDJSON
  // decoder ignores every data: line, so route SSE through the Chat decoder.
  const responseFormat = targetFormat === FORMATS.OLLAMA && upstreamContentType.includes("text/event-stream")
    ? FORMATS.OPENAI
    : targetFormat;

  const deferNativeGeminiSuccess = sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI;
  const isResponsesPassthrough = sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat === FORMATS.OPENAI_RESPONSES;
  const deferSuccess = deferNativeGeminiSuccess || isResponsesPassthrough;
  const reportRequestSuccess = () => {
    if (!onRequestSuccess) return;
    return Promise.resolve()
      .then(onRequestSuccess)
      .catch(err => {
        console.error("[ChatCore] onRequestSuccess failed:", err?.message || err);
      });
  };
  if (onRequestSuccess && !deferSuccess) {
    reportRequestSuccess();
  }

  const nativeGeminiJson = sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI
    && upstreamContentType.includes("application/json");
  const initialDetailWrite = saveRequestDetail(buildRequestDetail({
    provider, model, connectionId,
    latency: { ttft: 0, total: Date.now() - requestStartTime },
    tokens: { prompt_tokens: 0, completion_tokens: 0 },
    request: extractRequestConfig(body, stream),
    providerRequest: finalBody || translatedBody || null,
    providerResponse: "[Streaming - raw response not captured]",
    response: { content: "[Streaming in progress...]", thinking: null, type: "streaming" },
    pxpipe,
    status: deferSuccess ? "pending" : "success",
  }, { id: streamDetailId })).catch(err => {
    console.error("[RequestDetail] Failed to save streaming request:", err.message);
  });
  const completeStream = (...args) => {
    const persist = () => onStreamComplete?.(...args);
    if (deferNativeGeminiSuccess || (!isResponsesPassthrough && args[0]?.error)) {
      return initialDetailWrite.then(persist);
    }
    const success = isResponsesPassthrough && !args[0]?.error && !args[0]?.incomplete ? reportRequestSuccess() : undefined;
    initialDetailWrite.then(() => success).then(persist).catch(err => {
      console.error("[RequestDetail] Failed to complete streaming request:", err?.message || err);
    });
    return success;
  };
  const transformStream = buildTransformStream({ provider, sourceFormat, targetFormat: responseFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, body, onStreamComplete: completeStream, onTerminal, onNativeResponseSuccess: deferNativeGeminiSuccess ? reportRequestSuccess : null, apiKey, credentials, nativeJson: nativeGeminiJson, nativeResponseProjection });
  transformStream.setTrace?.(streamTrace);

  // Terminal bytes when the stream aborts after HTTP 200 was already sent, so the
  // client sees a real error instead of a silently truncated stream.
  // Responses passthrough keeps its own response.failed shape; every other client
  // format gets the OpenAI error frame + [DONE], or `event: error` for Claude.
  const onAbortTerminal = nativeGeminiJson ? null : isResponsesPassthrough
    ? buildAbortedResponsesTerminalBytes
    : (message) => buildStreamErrorBytes(HTTP_STATUS.GATEWAY_TIMEOUT, message, sourceFormat);
  const transformedBody = pipeWithDisconnect(providerResponse, transformStream, streamController, onAbortTerminal, stallTimeoutMs, nativeGeminiJson,
    typeof transformStream.finalizeInterruptedResponse === "function" ? (error, clientCancelled, cause) => transformStream.finalizeInterruptedResponse({
      status: clientCancelled ? HTTP_STATUS.CLIENT_CLOSED_REQUEST : HTTP_STATUS.GATEWAY_TIMEOUT,
      error: error.message,
      clientCancelled,
      ...(isResponsesPassthrough && { cause }),
    }) : null, streamTrace);

  return {
    success: true,
    response: new Response(transformedBody, { headers: {
      ...SSE_HEADERS,
      ...upstreamResponseHeaders(providerResponse.headers),
      ...(preventReplay && { "x-should-retry": "false" }),
      // Gemini streamGenerateContent also supports native JSON framing when
      // alt=sse is absent. Its transparent body must keep the upstream media type.
      ...(sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI && upstreamContentType
        ? { "Content-Type": providerResponse.headers.get("content-type") }
        : {}),
    } })
  };
}

/**
 * Build onStreamComplete callback for streaming usage tracking.
 */
export function buildOnStreamComplete({ targetFormat, provider, model, connectionId, apiKey, requestStartTime, body, stream, finalBody, translatedBody, clientRawRequest, pxpipe, reqTag, log, onRequestFailure }) {
  const streamDetailId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

  const onStreamComplete = async (contentObj, usage, ttftAt) => {
    const failure = contentObj?.error;
    const incomplete = contentObj?.incomplete;
    if (failure && !failure.clientCancelled && !failure.requestScoped && onRequestFailure) {
      await Promise.resolve().then(() => onRequestFailure(failure)).catch(err => {
        console.error("[ChatCore] onRequestFailure failed:", err?.message || err);
      });
    }
    const latency = {
      ttft: ttftAt ? ttftAt - requestStartTime : Date.now() - requestStartTime,
      total: Date.now() - requestStartTime
    };
    const safeContent = contentObj?.content || "[Empty streaming response]";
    const safeThinking = contentObj?.thinking || null;

    await saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency,
      tokens: usage || { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      providerResponse: safeContent,
      response: { content: safeContent, thinking: safeThinking, type: "streaming" },
      pxpipe,
      status: failure ? "error" : incomplete ? "incomplete" : "success",
    }, { id: streamDetailId })).catch(err => {
      console.error("[RequestDetail] Failed to update streaming content:", err.message);
    });

    // Persist stream usage to DB (no console line; the "📊 done" line below is authoritative)
    saveUsageStats({ targetFormat, provider, model, tokens: usage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, label: "STREAM USAGE", silent: true });
    if (log?.line) log.line(reqTag, failure ? "✗" : "📊",
      failure ? `FAILED ${failure.status} · ${failure.error}` : incomplete ? "INCOMPLETE" : formatDoneLine({ usage, latency }));
  };

  return { onStreamComplete, streamDetailId };
}
