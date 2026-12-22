// Helpers for OpenAI Responses API streaming termination + event framing
import { FORMATS } from "../translator/formats.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { formatSSE } from "./streamHelpers.js";

const RESPONSES_ERROR_STATUSES = {
  server_error: HTTP_STATUS.SERVER_ERROR,
  invalid_request_error: HTTP_STATUS.BAD_REQUEST,
  authentication_error: HTTP_STATUS.UNAUTHORIZED,
  permission_denied: HTTP_STATUS.FORBIDDEN,
  rate_limit_error: HTTP_STATUS.RATE_LIMITED,
  rate_limit_exceeded: HTTP_STATUS.RATE_LIMITED,
  service_unavailable_error: HTTP_STATUS.SERVICE_UNAVAILABLE,
};

export function responsesFailureStatus(error) {
  for (const value of [error?.status, error?.code]) {
    if (typeof value !== "number" && typeof value !== "string") continue;
    const status = Number(value);
    if (Number.isInteger(status) && status >= HTTP_STATUS.BAD_REQUEST && status <= 599) return status;
  }
  if (typeof error?.code === "string" && Object.hasOwn(RESPONSES_ERROR_STATUSES, error.code)) return RESPONSES_ERROR_STATUSES[error.code];
  if (typeof error?.type === "string" && Object.hasOwn(RESPONSES_ERROR_STATUSES, error.type)) return RESPONSES_ERROR_STATUSES[error.type];
  return HTTP_STATUS.BAD_GATEWAY;
}

// Responses API events that signal the stream has reached a terminal state
const OPENAI_RESPONSES_TERMINAL_EVENTS = new Set([
  "response.completed",
  "response.done",
  "response.failed",
  "response.incomplete",
  "error"
]);

export function getOpenAIResponsesEventName(eventName, chunk) {
  if (eventName) return eventName;
  if (chunk && typeof chunk.type === "string") return chunk.type;
  return null;
}

export function isOpenAIResponsesTerminalEvent(eventName, chunk) {
  const type = getOpenAIResponsesEventName(eventName, chunk);
  if (OPENAI_RESPONSES_TERMINAL_EVENTS.has(type)) return true;
  const status = chunk?.response?.status;
  return status === "completed" || status === "failed" || status === "incomplete";
}

const sharedEncoder = new TextEncoder();

// Encoded response.failed + [DONE] payload for aborted/stalled Responses passthrough streams
export function buildAbortedResponsesTerminalBytes() {
  return sharedEncoder.encode(`${formatIncompleteOpenAIResponsesStreamFailure()}data: [DONE]\n\n`);
}

// Synthesize a response.failed event for streams that close without a terminal event
export function formatIncompleteOpenAIResponsesStreamFailure() {
  return formatSSE({
    event: "response.failed",
    data: {
      type: "response.failed",
      response: {
        id: `resp_${Date.now()}`,
        status: "failed",
        error: {
          type: "stream_error",
          code: "stream_disconnected",
          message: "stream closed before response.completed"
        }
      }
    }
  }, FORMATS.OPENAI_RESPONSES);
}
