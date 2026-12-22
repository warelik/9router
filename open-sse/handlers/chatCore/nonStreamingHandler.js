import { FORMATS } from "../../translator/formats.js";
import { needsTranslation, responsesToolCalls } from "../../translator/index.js";
import { openAICompletionToClaudeMessage } from "../../translator/concerns/claudeMessage.js";
import { toOpenAIUsage } from "../../translator/concerns/usage.js";
import { ollamaBodyToOpenAI } from "../../translator/response/ollama-to-openai.js";
import { addBufferToUsage, filterUsageForFormat } from "../../utils/usageTracking.js";
import { createErrorResult } from "../../utils/error.js";
import { upstreamResponseHeaders } from "../../utils/upstreamHeaders.js";
import { isValidNativeGeminiResponse } from "../../utils/streamHelpers.js";
import { responsesFailureStatus } from "../../utils/responsesStreamHelpers.js";
import { HTTP_STATUS, REWRITTEN_RESPONSE_HEADERS } from "../../config/runtimeConfig.js";
import { normalizeChatReasoning, parseSSEToOpenAIResponse } from "./sseToJsonHandler.js";
import { unwrapClineEnvelope } from "../../shared/clineEnvelope.js";
import { buildRequestDetail, extractRequestConfig, extractUsageFromResponse, saveUsageStats, formatDoneLine } from "./requestDetail.js";
import { appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { decloakToolNames } from "../../utils/claudeCloaking.js";
import { restoreToolNames } from "../../utils/opencodeFingerprint.js";
import { normalizeMuseFunctionCallArguments, restoreMuseCustomToolCalls, restoreMuseNamespaceCalls } from "../../utils/museCloaking.js";
import { ROLE, RESPONSES_ITEM, RESPONSES_STATUS, OPENAI_FINISH, GEMINI_FINISH } from "../../translator/schema/index.js";
import { storeGeminiTurnSignature, storeGeminiThoughtSignature, storeGeminiServerParts, storeGeminiServerPartsForTurn } from "../../services/thoughtSignatureStore.js";
import { toOpenAIFinish } from "../../translator/concerns/finishReason.js";
import { RESPONSES_NAMESPACES } from "../../translator/schema/blocks.js";

function parseToolArguments(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function nativeGeminiErrorResult(providerResponse, status, message, responseBody = null) {
  const headers = new Headers(providerResponse.headers);
  for (const name of REWRITTEN_RESPONSE_HEADERS) headers.delete(name);
  headers.set("Content-Type", "application/json");
  headers.set("Access-Control-Allow-Origin", "*");
  const result = createErrorResult(status, message);
  return {
    ...result,
    nativeResponse: true,
    response: Response.json(responseBody || { error: { code: status, status: "INTERNAL", message } }, { status, headers }),
  };
}
function openAICompletionToResponses(responseBody, customToolNames, toolNameMap) {
  const choice = responseBody?.choices?.[0];
  if (!choice) return responseBody;

  const message = choice.message || {};
  const output = [];

  // Reasoning → a reasoning item (summary text), mirroring the streaming path.
  const reasoning = message.reasoning_content || message.reasoning;
  if (typeof reasoning === "string" && reasoning.length > 0) {
    output.push({
      type: RESPONSES_ITEM.REASONING,
      summary: [{ type: RESPONSES_ITEM.SUMMARY_TEXT, text: reasoning }],
    });
  }

  // Assistant text → a message item with output_text content.
  const text = typeof message.content === "string" ? message.content : "";
  if (text.length > 0) {
    output.push({
      type: RESPONSES_ITEM.MESSAGE,
      role: ROLE.ASSISTANT,
      content: [{ type: RESPONSES_ITEM.OUTPUT_TEXT, text, annotations: [] }],
    });
  }

  output.push(...responsesToolCalls(message.tool_calls, customToolNames, toolNameMap));

  const usage = responseBody.usage || {};
  // Responses has no "length"/"content_filter" status: a cut-off turn is `incomplete` with a reason.
  const incompleteReason = choice.finish_reason === OPENAI_FINISH.LENGTH ? "max_output_tokens"
    : choice.finish_reason === OPENAI_FINISH.CONTENT_FILTER ? "content_filter" : null;
  const status = incompleteReason ? "incomplete" : "completed";

  return {
    id: `resp_${responseBody.id || ""}`.replace(/^resp_chatcmpl-/, "resp_"),
    object: "response",
    created_at: responseBody.created || Math.floor(Date.now() / 1000),
    model: responseBody.model || "unknown",
    status,
    background: false,
    error: null,
    ...(incompleteReason ? { incomplete_details: { reason: incompleteReason } } : {}),
    output,
    usage: {
      input_tokens: usage.prompt_tokens || usage.input_tokens || 0,
      output_tokens: usage.completion_tokens || usage.output_tokens || 0,
      total_tokens: usage.total_tokens || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
      ...(usage.prompt_tokens_details ? { input_tokens_details: usage.prompt_tokens_details } : {}),
      ...(usage.completion_tokens_details ? { output_tokens_details: usage.completion_tokens_details } : {}),
    },
  };
}

/**
 * Translate non-streaming response body from provider format → OpenAI format.
 */
export function translateNonStreamingResponse(responseBody, targetFormat, sourceFormat, customToolNames = null, toolNameMap = null, turnScope = null, sessionId = null, serverPartsSessionId = null) {
  if (targetFormat === sourceFormat) return responseBody;
  if (typeof toolNameMap === "string") {
    [turnScope, sessionId, serverPartsSessionId] = [toolNameMap, turnScope, sessionId];
    toolNameMap = null;
  }
  const grouped = toolNameMap instanceof Map && toolNameMap.size > 0;
  if (sourceFormat === FORMATS.OPENAI_RESPONSES && (targetFormat === FORMATS.OPENAI || grouped
      || targetFormat === FORMATS.GEMINI || targetFormat === FORMATS.ANTIGRAVITY)) {
    const chat = translateNonStreamingResponse(responseBody, targetFormat, FORMATS.OPENAI, null, toolNameMap,
      turnScope, sessionId, serverPartsSessionId);
    return openAICompletionToResponses(chat, customToolNames, toolNameMap);
  }
  if (targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.CLAUDE) {
    return openAICompletionToClaudeMessage(responseBody);
  }
  if (targetFormat === FORMATS.OPENAI) return responseBody;

  // Gemini / Antigravity
  if (targetFormat === FORMATS.GEMINI || targetFormat === FORMATS.ANTIGRAVITY || targetFormat === FORMATS.GEMINI_CLI || targetFormat === FORMATS.VERTEX) {
    const response = responseBody.response || responseBody;
    if (!response?.candidates?.[0]) return responseBody;

    const candidate = response.candidates[0];
    const content = candidate.content;
    const usage = response.usageMetadata || responseBody.usageMetadata;
    let textContent = "", reasoningContent = "";
    const toolCalls = [];
    const serverParts = [];
    let turnSignature = null;

    if (content?.parts) {
      for (const part of content.parts) {
        // Server-executed tool parts (googleSearch on Gemini 3) are captured verbatim
        // for replay; they must not surface as text or set the pending signature.
        if (part.toolCall || part.toolResponse) {
          serverParts.push(part);
          continue;
        }
        const partSig = part.thoughtSignature || part.thought_signature;
        if (typeof partSig === "string" && partSig) turnSignature = partSig;
        if (part.thought === true && part.text) reasoningContent += part.text;
        else if (part.text !== undefined) textContent += part.text;
        if (part.functionCall) {
          const call = part.functionCall;
          const callId = call.id || `call_${call.name}_${Date.now()}_${toolCalls.length}`;
          // The call's own signature (or the one just before it) must come back with the call.
          if (turnSignature) {
            storeGeminiThoughtSignature(callId, turnSignature, sessionId, response.modelVersion, call);
            if (serverPartsSessionId && turnScope) {
              storeGeminiThoughtSignature(callId, turnSignature, JSON.stringify([serverPartsSessionId, turnScope]), response.modelVersion, call);
            }
            turnSignature = null;
          }
          if (serverParts.length) {
            storeGeminiServerParts(callId, serverParts, serverPartsSessionId, response.modelVersion, turnScope, call);
            serverParts.length = 0;
          }
          toolCalls.push({
            id: callId,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args || {}) }
          });
        }
        // Handle inline image data (from image generation models)
        const inlineData = part.inlineData || part.inline_data;
        if (inlineData?.data) {
          const mimeType = inlineData.mimeType || inlineData.mime_type || "image/png";
          textContent += `\n![image](data:${mimeType};base64,${inlineData.data})\n`;
        }
      }
    }

    const message = { role: "assistant" };
    if (textContent) message.content = textContent;
    if (reasoningContent) message.reasoning_content = reasoningContent;
    if (turnSignature && toolCalls.length === 0) {
      storeGeminiTurnSignature({
        reasoning: reasoningContent,
        content: textContent,
        scope: turnScope,
        sessionId: serverPartsSessionId,
      }, turnSignature, response.modelVersion);
    }
    if (serverParts.length) {
      storeGeminiServerPartsForTurn({
        reasoning: reasoningContent,
        content: textContent,
        scope: turnScope,
        sessionId: serverPartsSessionId,
      }, serverParts, response.modelVersion);
    }
    if (toolCalls.length > 0) message.tool_calls = toolCalls;
    if (!message.content && !message.tool_calls) message.content = "";

    let finishReason = toOpenAIFinish(candidate.finishReason || GEMINI_FINISH.STOP, FORMATS.GEMINI);
    if (finishReason === OPENAI_FINISH.STOP && toolCalls.length > 0) finishReason = OPENAI_FINISH.TOOL_CALLS;

    const result = {
      id: `chatcmpl-${response.responseId || Date.now()}`,
      object: "chat.completion",
      created: Math.floor(new Date(response.createTime || Date.now()).getTime() / 1000),
      model: response.modelVersion || "gemini",
      choices: [{ index: 0, message, finish_reason: finishReason }]
    };

    if (usage) {
      result.usage = toOpenAIUsage(usage, FORMATS.GEMINI);
    }
    // Same hand-off as the OpenAI-shaped branches above: Claude and Responses clients must not
    // receive a bare chat.completion body.
    if (sourceFormat === FORMATS.OPENAI_RESPONSES) return openAICompletionToResponses(result, customToolNames);
    if (sourceFormat === FORMATS.CLAUDE) return openAICompletionToClaudeMessage(result);
    return result;
  }

  // Claude
  if (targetFormat === FORMATS.CLAUDE) {
    // Always translate a Claude-format body to OpenAI, even if `content` is
    // missing/null (e.g. M3 with max_tokens:1 spends the budget on thinking
    // and returns `content: null`). Returning the raw body would leave the
    // OpenAI client without a `choices` array and surface as a UI test error.
    // Early return if the response is already in OpenAI format (has choices array)
    // or if it has content as a non-array value (likely a different non-Claude format).
    // Some providers (e.g. xiaomi-tokenplan) return OpenAI-format responses even when
    // the request was translated to Claude format — the targetFormat is Claude but the
    // actual response is OpenAI-native and needs no further translation.
    if (responseBody.choices || (responseBody.content && !Array.isArray(responseBody.content))) return responseBody;

    let textContent = "", thinkingContent = "";
    const toolCalls = [];

    for (const block of (responseBody.content || [])) {
      if (block.type === "text") {
        // Strip markdown code block markers (e.g. kimi wraps JSON in ```json...```)
        const raw = block.text ?? "";
        const text = raw.replace(/^\s*```\s*json\s*\n?/i, "").replace(/\n?\s*```\s*$/i, "");
        textContent += text;
      } else if (block.type === "thinking") thinkingContent += block.thinking || "";
      else if (block.type === "tool_use") {
        toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input || {}) } });
      }
    }

    const message = { role: "assistant" };
    if (textContent) message.content = textContent;
    if (thinkingContent) message.reasoning_content = thinkingContent;
    if (toolCalls.length > 0) message.tool_calls = toolCalls;
    if (!message.content && !message.tool_calls) message.content = "";

    let finishReason = responseBody.stop_reason || "stop";
    if (finishReason === "end_turn") finishReason = "stop";
    if (finishReason === "tool_use") finishReason = "tool_calls";

    const result = {
      id: `chatcmpl-${responseBody.id || Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: responseBody.model || "claude",
      choices: [{ index: 0, message, finish_reason: finishReason }]
    };

    if (responseBody.usage) {
      result.usage = {
        prompt_tokens: responseBody.usage.input_tokens || 0,
        completion_tokens: responseBody.usage.output_tokens || 0,
        total_tokens: (responseBody.usage.input_tokens || 0) + (responseBody.usage.output_tokens || 0)
      };
    }
    return result;
  }

  // Ollama
  if (targetFormat === FORMATS.OLLAMA) {
    // A compatible gateway (or the SSE parser) may already return a
    // Chat Completion. Reading it as native Ollama would discard its choices.
    if (Array.isArray(responseBody.choices) && responseBody.choices[0]?.message) return responseBody;
    return ollamaBodyToOpenAI(responseBody);
  }

  return responseBody;
}

/**
 * Handle non-streaming response from provider.
 */
export async function handleNonStreamingResponse(options) {
  return readNonStreamingResponse(options).finally(options.trackDone);
}

async function readNonStreamingResponse({ credentials, providerResponse, provider, model, sourceFormat, targetFormat, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, reqLogger, toolNameMap, customToolNames, appendLog, pxpipe, reqTag, log, nativeResponseProjection }) {
  const isNativeGeminiResponse = sourceFormat === FORMATS.GEMINI && targetFormat === FORMATS.GEMINI;
  const contentType = providerResponse.headers.get("content-type") || "";
  let responseBody;

  if (contentType.includes("text/event-stream")) {
    if (isNativeGeminiResponse) {
      const message = "Unexpected streaming response for non-streaming Gemini request";
      try { await providerResponse.body?.cancel(message); } catch { /* Keep the framing error even if upstream cancellation fails. */ }
      appendLog({ status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}` });
      return nativeGeminiErrorResult(providerResponse, HTTP_STATUS.BAD_GATEWAY, message);
    }
    const sseText = await providerResponse.text();
    const parsed = parseSSEToOpenAIResponse(sseText, model);
    if (!parsed) {
      appendLog({ status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}` });
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Invalid SSE response for non-streaming request");
    }
    if (parsed.error) {
      const upstreamStatus = Number(parsed.error.status);
      const status = Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus <= 599
        ? upstreamStatus
        : HTTP_STATUS.BAD_GATEWAY;
      appendLog({ status: `FAILED ${status}` });
      return createErrorResult(status, parsed.error.message || "Upstream SSE stream failed");
    }
    responseBody = parsed;
  } else {
    try {
      responseBody = await providerResponse.json();
    } catch (err) {
      appendLog({ status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}` });
      console.error(`[ChatCore] Failed to parse JSON from ${provider}:`, err.message);
      if (isNativeGeminiResponse) return nativeGeminiErrorResult(providerResponse, HTTP_STATUS.BAD_GATEWAY, `Invalid JSON response from ${provider}`);
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, `Invalid JSON response from ${provider}`);
    }
  }

  // Unwrap before any consumer reads choices/usage so non-stream clients get a
  // bare OpenAI body and usage tracking sees data.usage. No-op unless the
  // provider opts in via transport.quirks.clineEnvelope.
  responseBody = unwrapClineEnvelope(responseBody, provider);

  reqLogger.logProviderResponse(providerResponse.status, providerResponse.statusText, providerResponse.headers, responseBody);
  if (targetFormat === FORMATS.OPENAI_RESPONSES && (responseBody?.status === RESPONSES_STATUS.FAILED || responseBody?.error)) {
    const status = responsesFailureStatus(responseBody.error || responseBody);
    appendLog({ status: `FAILED ${status}` });
    return { ...createErrorResult(status, responseBody.error?.message || "Upstream Responses request failed"), requestScoped: true };
  }
  if (isNativeGeminiResponse) {
    if (!isValidNativeGeminiResponse(responseBody, nativeResponseProjection, false, true)) {
      const message = `Invalid native Gemini response from ${provider}`;
      appendLog({ status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}` });
      return nativeGeminiErrorResult(providerResponse, HTTP_STATUS.BAD_GATEWAY, message);
    }
    if (responseBody.error) {
      const reportedCode = Number(responseBody.error.code);
      const status = Number.isInteger(reportedCode) && reportedCode >= HTTP_STATUS.BAD_REQUEST && reportedCode <= 599
        ? reportedCode : HTTP_STATUS.BAD_GATEWAY;
      const message = typeof responseBody.error.message === "string"
        ? responseBody.error.message : `Native Gemini error from ${provider}`;
      appendLog({ status: `FAILED ${status}` });
      const validError = typeof responseBody.error === "object" && !Array.isArray(responseBody.error);
      return nativeGeminiErrorResult(providerResponse, status, message, validError ? responseBody : null);
    }
  }
  const incomplete = targetFormat === FORMATS.OPENAI_RESPONSES && responseBody?.status === RESPONSES_STATUS.INCOMPLETE;
  if (onRequestSuccess && !incomplete) {
    Promise.resolve()
      .then(onRequestSuccess)
      .catch(err => {
        console.error("[ChatCore] onRequestSuccess failed:", err?.message || err);
      });
  }

  // Decloak tool_use names once on raw Claude body, before any translation (INPUT side)
  responseBody = decloakToolNames(responseBody, toolNameMap);

  const usage = extractUsageFromResponse(responseBody);
  appendLog({ tokens: usage, status: incomplete ? "200 INCOMPLETE" : "200 OK" });
  saveUsageStats({ targetFormat, provider, model, tokens: usage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, silent: true });
  if (log?.line) log.line(reqTag, "📊", incomplete ? "INCOMPLETE" : formatDoneLine({ usage, latency: { total: Date.now() - requestStartTime } }));

  if (provider === "opencode" && targetFormat === FORMATS.OPENAI && sourceFormat !== targetFormat) {
    normalizeChatReasoning(responseBody, provider);
  }
  const translationInput = provider === "muse" ? normalizeMuseFunctionCallArguments(responseBody) : responseBody;
  const translatedResponse = needsTranslation(targetFormat, sourceFormat)
    ? translateNonStreamingResponse(translationInput, targetFormat, sourceFormat, customToolNames, toolNameMap, credentials?._geminiTurnScope, credentials?._clientSessionId, credentials?._geminiServerPartsSessionId)
    : translationInput;
  const isClaudeMessageResponse = sourceFormat === FORMATS.CLAUDE && translatedResponse?.type === "message";
  // Responses-format translation produces a `object:"response"` body with no
  // `choices`; skip the Chat-Completions-specific post-processing below for it.
  const isResponsesResponse = sourceFormat === FORMATS.OPENAI_RESPONSES && translatedResponse?.object === "response";

  // Fix finish_reason for tool_calls: some providers return non-standard values (e.g. "other")
  if (!isNativeGeminiResponse && translatedResponse?.choices?.[0]) {
    const choice = translatedResponse.choices[0];
    const msg = choice.message;
    const hasToolCalls = Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0;
    if (hasToolCalls && choice.finish_reason !== "tool_calls") {
      choice.finish_reason = "tool_calls";
    }
  }

  // Ensure OpenAI-required fields
  if (!isClaudeMessageResponse && !isResponsesResponse && !isNativeGeminiResponse) {
    if (!translatedResponse.object) translatedResponse.object = "chat.completion";
    if (!translatedResponse.created) translatedResponse.created = Math.floor(Date.now() / 1000);
  }

  // Strip Azure-specific fields
  if (!isClaudeMessageResponse && !isResponsesResponse && !isNativeGeminiResponse) {
    delete translatedResponse.prompt_filter_results;
    if (translatedResponse?.choices) {
      for (const choice of translatedResponse.choices) delete choice.content_filter_results;
    }
  }

  // Responses reports measured usage, not the client's context reserve.
  if (!isNativeGeminiResponse && sourceFormat !== FORMATS.OPENAI_RESPONSES && translatedResponse?.usage) {
    translatedResponse.usage = filterUsageForFormat(addBufferToUsage(translatedResponse.usage), sourceFormat);
  }

  if (!isClaudeMessageResponse && !isResponsesResponse && !isNativeGeminiResponse) {
    normalizeChatReasoning(translatedResponse, provider);
  }

  reqLogger.logConvertedResponse(translatedResponse);

  const totalLatency = Date.now() - requestStartTime;
  saveRequestDetail(buildRequestDetail({
    provider, model, connectionId,
    latency: { ttft: totalLatency, total: totalLatency },
    tokens: usage || { prompt_tokens: 0, completion_tokens: 0 },
    request: extractRequestConfig(body, stream),
    providerRequest: finalBody || translatedBody || null,
    providerResponse: responseBody || null,
    response: {
      content: translatedResponse?.choices?.[0]?.message?.content || translatedResponse?.content || null,
      thinking: translatedResponse?.choices?.[0]?.message?.reasoning_content || translatedResponse?.reasoning_content || null,
      finish_reason: translatedResponse?.choices?.[0]?.finish_reason || "unknown"
    },
    pxpipe,
    status: incomplete ? "incomplete" : "success"
  }, { endpoint: clientRawRequest?.endpoint || null })).catch(err => {
    console.error("[RequestDetail] Failed to save:", err.message);
  });

  const restored = restoreMuseCustomToolCalls(
    provider === "muse" ? restoreMuseNamespaceCalls(translatedResponse, toolNameMap) : translatedResponse, customToolNames);
  const output = isResponsesResponse && targetFormat !== sourceFormat
    ? restored
    : restoreToolNames(restored, toolNameMap);
  return {
    success: true,
    response: new Response(JSON.stringify(output), {
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", ...upstreamResponseHeaders(providerResponse.headers) }
    })
  };
}
