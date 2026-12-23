import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { refreshGoogleAiPlanToken, GOOGLE_AI_PLAN_PROVIDER } from "../services/googleAiPlanAuth.js";
import { isRealSignature, packSignature, SKIP_THOUGHT_SIGNATURE, unpackSignature } from "../utils/googleAiPlanSignature.js";

/**
 * GoogleAiPlanExecutor — Google AI Ultra plan on the Gemini Interactions API
 * (`/v1beta/interactions:createPerUserQuota`, stateless `store:false`).
 *
 * The routing engine speaks Gemini (`generateContent` shape) to this provider:
 * transformRequest converts it to an Interactions body, and the SSE event stream
 * is converted back into Gemini chunks (or one Gemini JSON for non-stream clients)
 * so the stock Gemini response translator handles thinking, tool calls and usage.
 *
 * Billing fence: only the plan's OAuth bearer is ever sent — never an API key,
 * x-goog-user-project or a DPoP proof (DPoP belongs to the token endpoint only).
 */

const FORBIDDEN_HEADERS = new Set(["x-goog-api-key", "x-goog-user-project", "dpop", "authorization", "x-9router-account-wait-ms"]);
// Transient 403 while Google provisions a new plan user (about a minute): wait and retry
const PERMISSION_PROPAGATION_DELAYS_MS = [2000, 4000, 8000, 15000];
// Stop holding the stream for an upfront error after this long without output
const HEAD_BUFFER_MAX_MS = 15_000;
// google.rpc status names an `error` event may carry instead of an HTTP code
const RPC_STATUS_HTTP = {
  INVALID_ARGUMENT: 400,
  FAILED_PRECONDITION: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  RESOURCE_EXHAUSTED: 429,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 504,
};
const SSE_HEADERS = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" };

// Interactions status → Gemini finishReason (Gemini translator maps STOP + calls → tool_calls)
const FINISH_REASON = {
  completed: "STOP",
  requires_action: "STOP",
  incomplete: "MAX_TOKENS",
};

// 429 classification (Google's partner error matrix)
const ALLOWANCE_TEXT = /\breached (?:your monthly|today's)\b[^\n]*?\b(?:allowance|limit)\b/i;
const SANITIZED_QUOTA = /\brate limit exceeded(?: for model \S+)? \((?:limit: (\d+) )?(?:tokens|requests|usage|allowance) per (?:month|day)\)/i;
const ALLOWANCE_QUOTA_ID = /Month|Per30Days|Week|PerDay/;
const UPGRADE_TIER = /\bupgrade your tier\b/i;
const RETRY_IN = /\bretry in\b/i;
const RESET_COUNTDOWN_MIN_MS = 300_000;
const SCOPE_INSUFFICIENT = /\binsufficient authentication scopes\b|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i;
const CONFIG_PROBLEM = /SERVICE_DISABLED|oauth client is not authorized/i;
const PERMISSION_PROPAGATION = /\bpropagation of the new permission may take a few minutes\b/i;
const UNSUPPORTED_LOCATION = /\blocation is not supported\b|\bnot available in your current location\b/i;
const UNSUPPORTED_FOR_PLAN = /not supported for per-user quota|(?:isn't|aren't) supported for this request/i;
const PLAN_NAME = "Google AI Ultra plan";

// Gemini inline/file part → Interactions media content (image | audio | video | document)
function mediaContent(mime, source) {
  const mimeType = mime || "application/octet-stream";
  const kind = mimeType.split("/")[0];
  const type = kind === "image" || kind === "audio" || kind === "video" ? kind : "document";
  return { type, mime_type: mimeType, ...source };
}

function partsText(parts) {
  return (parts || []).map((p) => (typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n");
}

const isResultWrapper = (v) => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && "result" in v;

function functionResultValue(response) {
  // The Gemini translator nests tool output as { result: { result: text } }
  let value = response;
  while (isResultWrapper(value)) value = value.result;
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? "");
}

// Gemini contents[] → Interactions input steps
function contentsToSteps(contents) {
  const steps = [];
  let callSeq = 0;
  const explicitIds = new Set((contents || []).flatMap(content => (Array.isArray(content?.parts) ? content.parts : [])
    .flatMap(part => [part?.functionCall?.id, part?.functionResponse?.id])).filter(Boolean));
  const nextCallId = () => {
    let id;
    do { id = `call_${++callSeq}`; } while (explicitIds.has(id));
    return id;
  };
  // functionResponse without an id answers the oldest unanswered call of that name
  const unansweredByName = new Map();

  for (const content of contents || []) {
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    if (content?.role === "model") {
      // Signed thoughts lead the turn (thought → output → call), as Interactions emitted them
      const thoughts = new Map();
      const addThought = (signature, summary) => {
        if (!thoughts.has(signature) || summary) {
          thoughts.set(signature, { type: "thought", signature, ...(summary ? { summary } : {}) });
        }
      };
      const rest = [];
      for (const part of parts) {
        const sig = part.thoughtSignature || part.thought_signature;
        if (part.functionCall) {
          const { thoughts: packed, own } = unpackSignature(sig);
          for (const t of packed) addThought(t);
          rest.push({ call: part.functionCall, own });
          continue;
        }
        if (isRealSignature(sig)) {
          const summary = part.thought === true && part.text ? [{ type: "text", text: part.text }] : undefined;
          addThought(sig, summary);
        }
        if (part.thought !== true && typeof part.text === "string" && part.text.trim()) rest.push({ text: part.text });
      }

      steps.push(...thoughts.values());
      let signed = thoughts.size > 0;
      for (const item of rest) {
        if (item.text !== undefined) {
          const last = steps[steps.length - 1];
          if (last?.type === "model_output") last.content.push({ type: "text", text: item.text });
          else steps.push({ type: "model_output", content: [{ type: "text", text: item.text }] });
          continue;
        }
        const fc = item.call;
        const id = fc.id || nextCallId();
        const signature = item.own ?? (signed ? undefined : SKIP_THOUGHT_SIGNATURE);
        if (item.own) signed = true;
        const step = { type: "function_call", id, name: fc.name, arguments: fc.args || {}, ...(signature ? { signature } : {}) };
        steps.push(step);
        const queue = unansweredByName.get(fc.name) || [];
        queue.push({ step, synthetic: !fc.id });
        unansweredByName.set(fc.name, queue);
      }
      continue;
    }

    // user (and function) role
    let userContent = [];
    const flushUser = () => {
      if (userContent.length) steps.push({ type: "user_input", content: userContent });
      userContent = [];
    };
    for (const part of parts) {
      if (part.functionResponse) {
        flushUser();
        const fr = part.functionResponse;
        const queue = unansweredByName.get(fr.name);
        let index = fr.id ? (queue?.findIndex(entry => entry.step.id === fr.id) ?? -1) : 0;
        if (fr.id && index < 0) index = queue?.findIndex(entry => entry.synthetic) ?? -1;
        const matched = index >= 0 ? queue?.splice(index, 1)[0] : undefined;
        if (fr.id && matched?.synthetic) matched.step.id = fr.id;
        const callId = fr.id || matched?.step.id || nextCallId();
        steps.push({ type: "function_result", call_id: callId, name: fr.name, result: functionResultValue(fr.response), is_error: false });
        continue;
      }
      const inline = part.inlineData || part.inline_data;
      if (inline?.data) {
        userContent.push(mediaContent(inline.mimeType || inline.mime_type, { data: inline.data }));
        continue;
      }
      const file = part.fileData || part.file_data;
      if (file?.fileUri || file?.file_uri) {
        userContent.push(mediaContent(file.mimeType || file.mime_type, { uri: file.fileUri || file.file_uri }));
        continue;
      }
      if (typeof part.text === "string" && part.text.trim()) userContent.push({ type: "text", text: part.text });
    }
    flushUser();
  }
  return steps;
}

const COUNT_FIELDS = new Set(["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]);
const SCHEMA_MAPS = new Set(["properties", "$defs", "definitions", "patternProperties"]);
const SCHEMA_CHILDREN = new Set(["items", "not", "contains", "additionalProperties", "anyOf", "oneOf", "allOf", "prefixItems"]);

function interactionSchema(schema) {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(interactionSchema);
  const out = { ...schema };
  for (const [key, value] of Object.entries(schema)) {
    if (COUNT_FIELDS.has(key) && typeof value === "string" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) {
      out[key] = Number(value);
    } else if (SCHEMA_MAPS.has(key) && value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, interactionSchema(child)]));
    } else if (SCHEMA_CHILDREN.has(key)) {
      out[key] = interactionSchema(value);
    }
  }
  return out;
}

function toolsToInteractions(tools) {
  const out = [];
  for (const tool of tools || []) {
    for (const fn of tool?.functionDeclarations || []) {
      out.push({
        type: "function",
        name: fn.name,
        description: fn.description || "",
        parameters: interactionSchema(fn.parameters || fn.parametersJsonSchema || { type: "object", properties: {} }),
      });
    }
  }
  return out;
}

function toolChoiceToInteractions(toolConfig) {
  const cfg = toolConfig?.functionCallingConfig;
  const mode = typeof cfg?.mode === "string" ? cfg.mode.toLowerCase() : "";
  if (!mode || mode === "auto") return undefined;
  if (mode === "any" && Array.isArray(cfg.allowedFunctionNames) && cfg.allowedFunctionNames.length) {
    return { allowed_tools: { mode: "any", tools: [...cfg.allowedFunctionNames] } };
  }
  return mode === "any" || mode === "none" ? mode : undefined;
}

function generationConfigToInteractions(gc = {}) {
  const out = {};
  const thinking = gc.thinkingConfig || {};
  if (typeof thinking.thinkingLevel === "string" && thinking.thinkingLevel) {
    out.thinking_level = thinking.thinkingLevel.toLowerCase();
    if (thinking.includeThoughts !== false) out.thinking_summaries = "auto";
  }
  if (Number.isFinite(gc.maxOutputTokens)) out.max_output_tokens = gc.maxOutputTokens;
  if (Number.isFinite(gc.temperature)) out.temperature = gc.temperature;
  if (Number.isFinite(gc.topP)) out.top_p = gc.topP;
  if (Array.isArray(gc.stopSequences) && gc.stopSequences.length) out.stop_sequences = [...gc.stopSequences];
  return out;
}

// Gemini generateContent body → Interactions body
export function geminiToInteractionsBody(model, body) {
  const req = body?.request && typeof body.request === "object" ? body.request : (body || {});
  const system = partsText(req.systemInstruction?.parts);
  const tools = toolsToInteractions(req.tools);
  const toolChoice = tools.length ? toolChoiceToInteractions(req.toolConfig) : undefined;
  const generationConfig = generationConfigToInteractions(req.generationConfig);
  if (toolChoice) generationConfig.tool_choice = toolChoice;
  return {
    model: String(model || body?.model || "").replace(/^models\//, ""),
    store: false,
    stream: true,
    ...(system ? { system_instruction: system } : {}),
    ...(tools.length ? { tools } : {}),
    generation_config: generationConfig,
    input: contentsToSteps(req.contents),
  };
}

function parseJsonObject(text) {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Folds Interactions stream events into Gemini response chunks.
 * push(event) returns the chunks to emit; `completed` turns true on interaction.completed.
 */
export class InteractionsToGemini {
  constructor(model) {
    this.model = model;
    this.responseId = `gaip-${Date.now().toString(36)}`;
    this.open = new Map();
    this.completed = false;
    this.error = null;
    this.parts = [];
    // Thought signatures not yet attached to a call (packed onto the next one)
    this.pendingThoughts = [];
  }

  chunk(parts, extra = null) {
    const candidate = { content: { role: "model", parts }, index: 0, ...(extra?.finishReason ? { finishReason: extra.finishReason } : {}) };
    return {
      candidates: [candidate],
      ...(extra?.usageMetadata ? { usageMetadata: extra.usageMetadata } : {}),
      modelVersion: this.model,
      responseId: this.responseId,
    };
  }

  emit(out, part) {
    this.parts.push(part);
    out.push(this.chunk([part]));
  }

  openStep(index, type, step = {}) {
    let entry = null;
    if (type === "thought") entry = { kind: "thought", signature: step.signature || null };
    else if (type === "model_output") entry = { kind: "text" };
    else if (type === "function_call") {
      const args = step.arguments;
      const initialArgs = args === undefined || (args?.constructor === Object && Object.keys(args).length === 0)
        ? "" : typeof args === "string" ? args : JSON.stringify(args);
      entry = { kind: "call", id: step.id, name: step.name, args: initialArgs, signature: step.signature };
    }
    if (entry) this.open.set(index, entry);
    return entry;
  }

  closeStep(index, out) {
    const entry = this.open.get(index);
    if (!entry) return;
    this.open.delete(index);
    if (entry.kind === "thought" && isRealSignature(entry.signature)) {
      this.pendingThoughts.push(entry.signature);
    } else if (entry.kind === "call") {
      const args = parseJsonObject(entry.args);
      if (typeof entry.name !== "string" || !entry.name.trim() || !args) {
        this.error = { code: 502, message: "Invalid Google AI plan function call" };
        return;
      }
      const signature = packSignature(this.pendingThoughts, entry.signature);
      const part = {
        functionCall: { ...(entry.id ? { id: entry.id } : {}), name: entry.name, args },
        ...(signature ? { thoughtSignature: signature } : {}),
      };
      this.pendingThoughts = [];
      this.emit(out, part);
    }
  }

  closeAll(out) {
    for (const index of [...this.open.keys()].sort((a, b) => a - b)) {
      this.closeStep(index, out);
      if (this.error) break;
    }
  }

  push(event) {
    const out = [];
    if (!event || typeof event !== "object" || this.error || this.completed) return out;
    switch (event.event_type) {
      case "step.start": {
        if (event.index === undefined || !event.step || this.open.has(event.index)) break;
        const entry = this.openStep(event.index, event.step.type, event.step);
        if (entry?.kind === "thought") {
          for (const p of event.step.summary || []) if (p?.text) this.emit(out, { thought: true, text: p.text });
        } else if (entry?.kind === "text") {
          for (const p of event.step.content || []) if (p?.text) this.emit(out, { text: p.text });
        }
        break;
      }
      case "step.delta": {
        const delta = event.delta;
        if (event.index === undefined || !delta) break;
        let entry = this.open.get(event.index);
        if (!entry) {
          // Delta before its step.start: infer the step from the delta kind
          const inferred = delta.type === "text" ? "model_output"
            : delta.type === "arguments_delta" ? "function_call"
              : (delta.type === "thought_summary" || delta.type === "thought_signature") ? "thought" : null;
          entry = inferred ? this.openStep(event.index, inferred) : null;
          if (!entry) break;
        }
        if (delta.type === "thought_summary" && entry.kind === "thought" && delta.content?.text) {
          this.emit(out, { thought: true, text: delta.content.text });
        } else if (delta.type === "thought_signature" && delta.signature && entry.kind !== "text") {
          entry.signature = delta.signature;
        } else if (delta.type === "text" && entry.kind === "text" && delta.text) {
          this.emit(out, { text: delta.text });
        } else if (delta.type === "arguments_delta" && entry.kind === "call" && delta.arguments) {
          entry.args += delta.arguments;
        }
        break;
      }
      case "step.stop":
        if (event.index !== undefined) this.closeStep(event.index, out);
        break;
      case "interaction.completed": {
        const interaction = event.interaction || {};
        const finishReason = FINISH_REASON[interaction.status];
        if (!finishReason) {
          // failed / cancelled / unknown: never report a partial answer as a success
          this.error = {
            ...(interaction.error && typeof interaction.error === "object" ? interaction.error : {}),
            code: interaction.error?.code ?? 502,
            message: interaction.error?.message || `Google AI plan interaction ended with status "${interaction.status || "unknown"}"`,
          };
          break;
        }
        this.closeAll(out);
        if (this.error) break;
        // Thoughts with no call after them stay replayable for Gemini-native clients
        for (const sig of this.pendingThoughts) this.emit(out, { thoughtSignature: sig });
        this.pendingThoughts = [];
        const usage = interaction.usage || {};
        this.finishReason = finishReason;
        this.usageMetadata = {
          promptTokenCount: usage.total_input_tokens || 0,
          cachedContentTokenCount: usage.total_cached_tokens || 0,
          candidatesTokenCount: usage.total_output_tokens || 0,
          thoughtsTokenCount: usage.total_thought_tokens || 0,
          totalTokenCount: usage.total_tokens || 0,
        };
        out.push(this.chunk([], { finishReason, usageMetadata: this.usageMetadata }));
        this.completed = true;
        break;
      }
      case "error":
        this.error = event.error || { message: "Google AI plan stream error" };
        break;
      default:
        // interaction.created / interaction.status_update carry nothing to render
        break;
    }
    return out;
  }

  // Single Gemini JSON for non-stream clients: merge adjacent text/thought deltas
  toJson() {
    const merged = [];
    for (const part of this.parts) {
      const last = merged[merged.length - 1];
      const isText = typeof part.text === "string" && !part.functionCall && !part.thoughtSignature;
      const lastIsText = last && typeof last.text === "string" && !last.functionCall && !last.thoughtSignature;
      if (isText && lastIsText && !!last.thought === !!part.thought) last.text += part.text;
      else merged.push({ ...part });
    }
    return this.chunk(merged, { finishReason: this.finishReason, usageMetadata: this.usageMetadata });
  }
}

// Parse SSE `data:` lines of a byte stream into JSON events
async function* readSseEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const records = buffer.split(/\r?\n\r?\n/);
      buffer = records.pop() || "";
      for (const record of records) {
        const event = parseSseRecord(record);
        if (event) yield event;
      }
    }
    const event = parseSseRecord(buffer + decoder.decode());
    if (event) yield event;
  } finally {
    // Stopped early (completed/error/client cancel): close the upstream body instead of leaving it open
    if (!finished) reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

function parseSseRecord(record) {
  const payload = [...record.matchAll(/^data:[ \t]?(.*)$/gm)].map(match => match[1]).join("\n").trim();
  if (!payload) return null;
  try {
    const event = JSON.parse(payload);
    if (event && typeof event.event_type === "string") return event;
    if (event?.error) return { event_type: "error", error: event.error };
  } catch { /* malformed provider data */ }
  return { event_type: "error", error: { code: HTTP_STATUS.BAD_GATEWAY, message: "Invalid Google AI plan stream event" } };
}

function errorStatus(error) {
  const code = Number(error?.code);
  if (Number.isInteger(code) && code >= 400 && code <= 599) return code;
  return RPC_STATUS_HTTP[error?.code] || RPC_STATUS_HTTP[error?.status] || 502;
}

function errorResponse(error) {
  const status = errorStatus(error);
  return new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } });
}

async function toGeminiJsonResponse(response, model) {
  const folder = new InteractionsToGemini(model);
  for await (const event of readSseEvents(response.body)) {
    folder.push(event);
    if (folder.error) return errorResponse(folder.error);
    if (folder.completed) break;
  }
  if (!folder.completed) return errorResponse({ code: 502, message: "Google AI plan stream ended before the interaction completed" });
  return new Response(JSON.stringify(folder.toJson()), { status: 200, headers: { "Content-Type": "application/json" } });
}

// Buffer events until the first output chunk so an upfront `error` event becomes an HTTP error
async function toGeminiSseResponse(response, model) {
  const folder = new InteractionsToGemini(model);
  const events = readSseEvents(response.body);
  const head = [];
  let pendingNext = null;
  const deadline = Date.now() + HEAD_BUFFER_MAX_MS;
  while (head.length === 0 && !folder.completed) {
    pendingNext = pendingNext || events.next();
    const remaining = deadline - Date.now();
    let timer;
    const timedOut = Symbol("timeout");
    const result = remaining > 0
      ? await Promise.race([pendingNext, new Promise((resolve) => { timer = setTimeout(() => resolve(timedOut), remaining); })])
      : timedOut;
    clearTimeout(timer);
    // Slow first output (long thinking): stream anyway; the pending read is consumed below
    if (result === timedOut) break;
    pendingNext = null;
    if (result.done) return errorResponse({ code: 502, message: "Google AI plan stream ended before the interaction completed" });
    head.push(...folder.push(result.value));
    if (folder.error) {
      await events.return?.();
      return errorResponse(folder.error);
    }
  }

  const encoder = new TextEncoder();
  const encode = (chunk) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of head) controller.enqueue(encode(chunk));
    },
    async pull(controller) {
      try {
        while (true) {
          if (folder.completed) {
            controller.close();
            await events.return?.();
            return;
          }
          const next = pendingNext || events.next();
          pendingNext = null;
          const { value, done } = await next;
          if (done) {
            controller.error(new Error("Google AI plan stream ended before the interaction completed"));
            return;
          }
          const chunks = folder.push(value);
          // Flush any chunks emitted before a later step triggered folder.error.
          for (const chunk of chunks) controller.enqueue(encode(chunk));
          if (folder.error) {
            controller.enqueue(encode({ error: { ...folder.error, code: errorStatus(folder.error) } }));
            controller.close();
            await events.return?.();
            return;
          }
          if (chunks.length > 0) return;
        }
      } catch (err) {
        controller.error(err);
        await events.return?.();
      }
    },
    async cancel() {
      await events.return?.();
    },
  });
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

function wantsNativeJsonArray(opts) {
  if (opts?.stream === false || opts?.credentials?.nativeGeminiPassthrough !== true) return false;
  const query = opts.credentials?.nativeGeminiRequest?.query;
  if (!query) return false;
  const params = query instanceof URLSearchParams ? query : new URLSearchParams(query);
  const alt = params.get("alt");
  return typeof alt === "string" && alt.toLowerCase() === "json";
}

// Stream a valid JSON array ([{...},{...}]) for native Gemini alt=json requests
async function toGeminiJsonArrayResponse(response, model) {
  const folder = new InteractionsToGemini(model);
  const events = readSseEvents(response.body);
  const head = [];
  let pendingNext = null;
  const deadline = Date.now() + HEAD_BUFFER_MAX_MS;
  while (head.length === 0 && !folder.completed) {
    pendingNext = pendingNext || events.next();
    const remaining = deadline - Date.now();
    let timer;
    const timedOut = Symbol("timeout");
    const result = remaining > 0
      ? await Promise.race([pendingNext, new Promise((resolve) => { timer = setTimeout(() => resolve(timedOut), remaining); })])
      : timedOut;
    clearTimeout(timer);
    if (result === timedOut) break;
    pendingNext = null;
    if (result.done) return errorResponse({ code: 502, message: "Google AI plan stream ended before the interaction completed" });
    head.push(...folder.push(result.value));
    if (folder.error) {
      await events.return?.();
      return errorResponse(folder.error);
    }
  }

  const encoder = new TextEncoder();
  let started = false;
  let emitted = 0;
  const encodeItem = (chunk) => {
    const prefix = started ? (emitted > 0 ? "," : "") : (started = true, "[");
    emitted++;
    return encoder.encode(`${prefix}${JSON.stringify(chunk)}`);
  };
  const stream = new ReadableStream({
    start(controller) {
      if (head.length > 0) {
        for (const chunk of head) controller.enqueue(encodeItem(chunk));
      }
    },
    async pull(controller) {
      try {
        while (true) {
          if (folder.completed) {
            controller.enqueue(encoder.encode(started ? "]" : "[]"));
            controller.close();
            await events.return?.();
            return;
          }
          const next = pendingNext || events.next();
          pendingNext = null;
          const { value, done } = await next;
          if (done) {
            controller.error(new Error("Google AI plan stream ended before the interaction completed"));
            return;
          }
          const chunks = folder.push(value);
          for (const chunk of chunks) controller.enqueue(encodeItem(chunk));
          if (folder.error) {
            controller.enqueue(encodeItem({ error: { ...folder.error, code: errorStatus(folder.error) } }));
            controller.enqueue(encoder.encode("]"));
            controller.close();
            await events.return?.();
            return;
          }
          if (chunks.length > 0) return;
        }
      } catch (err) {
        controller.error(err);
        await events.return?.();
      }
    },
    async cancel() {
      await events.return?.();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
}

function retryDelayMs(error, headers) {
  const details = Array.isArray(error?.details) ? error.details : [];
  const retryInfo = details.find((d) => String(d?.["@type"] || "").endsWith("google.rpc.RetryInfo"));
  const match = typeof retryInfo?.retryDelay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(retryInfo.retryDelay) : null;
  if (match) return Math.round(Number(match[1]) * 1000);
  const header = headers?.get?.("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function quotaViolation(error) {
  const details = Array.isArray(error?.details) ? error.details : [];
  const failure = details.find((d) => String(d?.["@type"] || "").endsWith("google.rpc.QuotaFailure"));
  const violations = Array.isArray(failure?.violations) ? failure.violations : [];
  const violation = violations.find((v) => ALLOWANCE_QUOTA_ID.test(String(v?.quotaId || ""))) || violations[0];
  if (!violation) return null;
  const value = violation.quotaValue !== undefined && String(violation.quotaValue).trim() !== "" ? Number(violation.quotaValue) : undefined;
  return { allowance: ALLOWANCE_QUOTA_ID.test(String(violation.quotaId || "")), value };
}

// "unavailable" (plan lacks model/feature) | "allowance" (monthly, account-wide) | "burst" (per-minute)
function classifyQuota(error, message, waitMs) {
  const allowanceText = ALLOWANCE_TEXT.test(message);
  const sanitized = SANITIZED_QUOTA.exec(message);
  const quota = quotaViolation(error);
  const upgradeOnly = UPGRADE_TIER.test(message) && !RETRY_IN.test(message) && waitMs === undefined;
  if (sanitized?.[1] === "0" || (!allowanceText && (quota?.value === 0 || upgradeOnly))) return "unavailable";
  if (allowanceText || sanitized || quota?.allowance || (waitMs !== undefined && waitMs >= RESET_COUNTDOWN_MIN_MS)) return "allowance";
  return "burst";
}

export class GoogleAiPlanExecutor extends BaseExecutor {
  constructor() {
    super(GOOGLE_AI_PLAN_PROVIDER, PROVIDERS[GOOGLE_AI_PLAN_PROVIDER]);
  }

  buildUrl() {
    return `${this.config.baseUrl}${this.config.interactionsPath}`;
  }

  buildHeaders(credentials) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...this.config.headers,
    };
    // Plan bearer only — never fall back to an API key (billing fence)
    if (credentials?.accessToken) headers.Authorization = `Bearer ${credentials.accessToken}`;
    return headers;
  }

  transformRequest(model, body) {
    return geminiToInteractionsBody(model, body);
  }

  async execute(opts) {
    const overrideHeaders = opts.providerOverrides?.headers;
    const safeOverrides = overrideHeaders
      ? {
        ...opts.providerOverrides,
        headers: Object.fromEntries(Object.entries(overrideHeaders).filter(([k]) => !FORBIDDEN_HEADERS.has(k.toLowerCase()))),
      }
      : opts.providerOverrides;
    const result = await super.execute({ ...opts, providerOverrides: safeOverrides });
    if (!result?.response?.ok) return result;
    if (!result.response.body) {
      result.response = errorResponse({ code: 502, message: "Google AI plan stream ended before the interaction completed" });
      return result;
    }
    result.response = opts.stream === false
      ? await toGeminiJsonResponse(result.response, opts.model)
      : wantsNativeJsonArray(opts)
        ? await toGeminiJsonArrayResponse(result.response, opts.model)
        : await toGeminiSseResponse(result.response, opts.model);
    return result;
  }

  // Only the provisioning 403 is retried; leave longer cooldowns to the caller.
  async computeRetryDelay(response, attempt) {
    const retryAfter = retryDelayMs(null, response.headers);
    if (response.status !== HTTP_STATUS.FORBIDDEN) return retryAfter > 0 ? false : null;
    const text = await response.clone().text().catch(() => "");
    if (!PERMISSION_PROPAGATION.test(text)) return false;
    const backoff = PERMISSION_PROPAGATION_DELAYS_MS[attempt - 1];
    return backoff !== undefined && !(retryAfter > backoff) ? backoff : false;
  }

  async refreshCredentials(credentials, log) {
    const result = await refreshGoogleAiPlanToken(credentials, log);
    if (!result?.accessToken) return result;
    // Keep the DPoP key on the in-memory credentials after Object.assign
    return { ...result, providerSpecificData: { ...(credentials.providerSpecificData || {}), ...result.providerSpecificData } };
  }

  parseError(response, bodyText) {
    let parsed = null;
    try { parsed = JSON.parse(bodyText || "{}"); } catch { parsed = null; }
    // 401s and gateway 403s arrive as a one-element array of google.rpc.Status
    const error = (Array.isArray(parsed) ? parsed[0] : parsed)?.error;
    const message = (typeof error === "string" ? error : error?.message) || bodyText || `HTTP ${response.status}`;
    const status = response.status;

    if (status === 429) {
      const waitMs = retryDelayMs(error, response.headers);
      const kind = classifyQuota(error, message, waitMs);
      if (kind === "unavailable") {
        return { status: 400, message: `This model or feature isn't available on the ${PLAN_NAME}. Switch to another Gemini model.` };
      }
      if (kind === "allowance") {
        const resetMs = waitMs !== undefined && waitMs >= RESET_COUNTDOWN_MIN_MS ? waitMs : undefined;
        return {
          status,
          message: `You've reached your monthly ${PLAN_NAME} allowance in third-party apps. Every plan model shares it.`,
          ...(resetMs ? { resetsAtMs: Date.now() + resetMs } : {}),
        };
      }
      return { status, message: `Google is limiting requests right now: ${message}` };
    }
    if (status === 403 && SCOPE_INSUFFICIENT.test(bodyText || "")) {
      return { status, message: `The ${PLAN_NAME} access was not granted for this Google account. Reconnect and approve access.` };
    }
    if (status === 403 && PERMISSION_PROPAGATION.test(message)) {
      // Still provisioning after the retries: transient, not an account problem
      return { status: 503, message: `Google is still enabling the ${PLAN_NAME} for this account. Try again in a minute.` };
    }
    if (status === 403 && !CONFIG_PROBLEM.test(bodyText || "")) {
      return { status, message: `This Google account doesn't have an eligible ${PLAN_NAME} (https://ai.dev/ultra).` };
    }
    if (status === 400 && UNSUPPORTED_FOR_PLAN.test(message)) {
      return { status, message: `This model or feature isn't available on the ${PLAN_NAME}. Switch to another Gemini model.` };
    }
    if (status === 400 && UNSUPPORTED_LOCATION.test(message)) {
      return { status, message: `Gemini API access isn't available in your region (${message})` };
    }
    return { status, message };
  }
}

export default GoogleAiPlanExecutor;
