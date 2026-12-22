/**
 * Stream-to-JSON Converter
 * Converts Responses API SSE stream to single JSON response
 * Used when client requests non-streaming but provider forces streaming (e.g., Codex)
 */

import { readResponsesJsonChunk } from "../utils/responsesJsonIdleTimeout.js";
import { RESPONSES_EVENT, RESPONSES_STATUS } from "../translator/schema/index.js";

/**
 * Process a single SSE message and update state accordingly.
 */
function processSSEMessage(msg, state) {
  if (state.terminal || !msg.trim()) return;

  const eventMatch = msg.match(/^event:\s*(.+)$/m);
  const dataStr = [...msg.matchAll(/^data:[ \t]?(.*)$/gm)].map(match => match[1]).join("\n").trim();
  if (!dataStr) return;
  if (dataStr === "[DONE]") {
    state.terminal = true;
    return;
  }

  let parsed;
  try { parsed = JSON.parse(dataStr); }
  catch { return; }
  if (!parsed || typeof parsed !== "object") return;

  const eventType = eventMatch?.[1].trim() || parsed.type;
  const response = parsed.response ?? (parsed.object === "response" ? parsed : null);
  const status = response?.status ?? parsed.status;
  const error = response?.error || parsed.error;

  if (response) {
    state.responseId = response.id || state.responseId;
    state.created = response.created_at ?? state.created;
  }
  if (eventType === RESPONSES_EVENT.OUTPUT_ITEM_DONE && parsed.item) {
    state.items.set(parsed.output_index ?? 0, parsed.item);
  }
  if (error || eventType === "error" || eventType === RESPONSES_EVENT.FAILED || status === RESPONSES_STATUS.FAILED) {
    state.status = RESPONSES_STATUS.FAILED;
    state.error = error || parsed;
  } else if (eventType === RESPONSES_EVENT.INCOMPLETE || status === RESPONSES_STATUS.INCOMPLETE) {
    state.status = RESPONSES_STATUS.INCOMPLETE;
  } else if (eventType === RESPONSES_EVENT.COMPLETED || eventType === "response.done" || status === RESPONSES_STATUS.COMPLETED) {
    state.status = RESPONSES_STATUS.COMPLETED;
  } else {
    return;
  }
  state.terminal = true;
  state.response = response;
}

const EMPTY_RESPONSE = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

/**
 * Convert Responses API SSE stream to single JSON response
 * @param {ReadableStream} stream - SSE stream from provider
 * @returns {Promise<Object>} Final JSON response in Responses API format
 */
export async function convertResponsesStreamToJson(stream) {
  if (!stream || typeof stream.getReader !== "function") {
    return { id: `resp_${Date.now()}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: RESPONSES_STATUS.FAILED, output: [], usage: { ...EMPTY_RESPONSE } };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const state = {
    responseId: "",
    created: Math.floor(Date.now() / 1000),
    status: "in_progress",
    items: new Map()
  };

  try {
    while (true) {
      const { done, value } = await readResponsesJsonChunk(reader);
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const messages = buffer.split(/\r?\n\r?\n/);
      buffer = messages.pop() || "";

      for (const msg of messages) {
        processSSEMessage(msg, state);
        if (state.terminal) break;
      }
      if (state.terminal) {
        reader.cancel().catch(() => {});
        break;
      }
    }

    // Flush remaining buffer (last event may not end with \n\n)
    buffer += decoder.decode();
    if (buffer.trim()) {
      processSSEMessage(buffer, state);
    }
  } finally {
    reader.releaseLock();
  }

  // Build output array from accumulated items (ordered by index)
  const output = [];
  const maxIndex = state.items.size > 0 ? Math.max(...state.items.keys()) : -1;
  for (let i = 0; i <= maxIndex; i++) {
    output.push(state.items.get(i) || { type: "message", content: [], role: "assistant" });
  }

  return {
    ...state.response,
    id: state.responseId || `resp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    created_at: state.created,
    status: state.status,
    output: Array.isArray(state.response?.output) && state.response.output.length ? state.response.output : output,
    usage: { ...EMPTY_RESPONSE, ...state.response?.usage },
    ...(state.error ? { error: state.error } : {}),
  };
}
