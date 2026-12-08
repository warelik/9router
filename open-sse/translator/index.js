import { FORMATS } from "./formats.js";
import { OPENAI_TOOL_CHOICE_NONE } from "./schema/index.js";
import { ensureToolCallIds, fixMissingToolResponses, isGeminiFamilyTarget } from "./concerns/toolCall.js";
import { prepareClaudeRequest, ensureTrailingUserTurn } from "./formats/claude.js";
import { cloakClaudeTools, decloakStreamChunk } from "../utils/claudeCloaking.js";
import { cloakMuseTools, isMuseCodeSubscription, normalizeMuseResponsesTools, reserveMuseTopLevelToolNames } from "../utils/museCloaking.js";
import { restoreToolNames } from "../utils/opencodeFingerprint.js";
import { filterToOpenAIFormat } from "./formats/openai.js";
import { adaptAIStudioStructuredOutput } from "./formats/gemini.js";
import { normalizeThinkingConfig } from "../services/provider.js";
import { applyThinking, captureThinking, stripThinkingSuffix } from "./concerns/thinkingUnified.js";
import { captureSessionId, captureConversationId } from "../utils/sessionManager.js";
import { ensureStreamToolCallIds } from "../utils/streamHelpers.js";
import { AntigravityExecutor } from "../executors/antigravity.js";
import { shouldPreserveNativeResponsesNamespaces, flattenResponsesNamespaces } from "./concerns/responsesNamespaces.js";
import { PROVIDERS } from "../providers/index.js";
import opencode from "../providers/registry/opencode.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { ROLE, GEMINI_ROLE } from "./schema/roles.js";
import { RESPONSES_NAMESPACES } from "./schema/blocks.js";

// Registry for translators. Lazy-init guards against circular-import order:
// translator modules call register() (side-effect) before this module's body runs.
// var (not let): hoisted as undefined so register() can run during circular import (no TDZ).
var requestRegistry;
var responseRegistry;

// Register translator
export function register(from, to, requestFn, responseFn) {
  requestRegistry ??= new Map();
  responseRegistry ??= new Map();
  const key = `${from}:${to}`;
  if (requestFn) {
    requestRegistry.set(key, requestFn);
  }
  if (responseFn) {
    responseRegistry.set(key, responseFn);
  }
}

// No-op: translators self-register via the static imports at the bottom of this file.
function ensureInitialized() {}

// Strip specific content types from messages (explicit opt-in via strip[] in PROVIDER_MODELS)
function stripContentTypes(body, stripList = []) {
  if (!stripList.length || !body.messages || !Array.isArray(body.messages)) return;
  const imageTypes = new Set(["image_url", "image"]);
  const audioTypes = new Set(["audio_url", "input_audio"]);
  const shouldStrip = (type) => {
    if (imageTypes.has(type)) return stripList.includes("image");
    if (audioTypes.has(type)) return stripList.includes("audio");
    return false;
  };
  for (const msg of body.messages) {
    if (!Array.isArray(msg.content)) continue;
    msg.content = msg.content.filter(part => !shouldStrip(part.type));
    if (msg.content.length === 0) msg.content = "";
  }
}

// Role the client's conversation actually ended on, in the source format's own
// shape — not every source uses messages[] (Gemini/Antigravity: contents[],
// Responses/Codex: input[]). Only an explicit trailing model/assistant turn is
// real prefill and must reach ensureTrailingUserTurn as ROLE.ASSISTANT; every
// other tail (including no role, e.g. a function output) stays undefined so
// the emptied-turn fix still applies.
function detectClientLastRole(body) {
  if (Array.isArray(body?.messages)) return body.messages[body.messages.length - 1]?.role;
  const items = Array.isArray(body?.contents) ? body.contents : Array.isArray(body?.input) ? body.input : null;
  if (!items) return undefined;
  const role = items[items.length - 1]?.role;
  return role === ROLE.ASSISTANT || role === GEMINI_ROLE.MODEL ? ROLE.ASSISTANT : undefined;
}

// Translate request: source -> openai -> target
export function translateRequest(sourceFormat, targetFormat, model, body, stream = true, credentials = null, provider = null, reqLogger = null, stripList = [], connectionId = null, clientTool = null, claudeBinding = null, serverPartsTenant = undefined) {
  ensureInitialized();
  let result = body;
  // Role the client actually ended on, before any translator drops an emptied turn.
  const clientLastRole = detectClientLastRole(body);
  // The original client may have prohibited all tools; downstream conversion
  // can drop tool_choice, so the intent is captured before any mutation.
  const clientDisablesTools = body?.tool_choice === OPENAI_TOOL_CHOICE_NONE;

  // Strip explicit content types (opt-in via strip[] in PROVIDER_MODELS entry)
  stripContentTypes(result, stripList);

  // Normalize thinking config while preserving user and tool-result turns.
  normalizeThinkingConfig(result);

  // Always ensure tool_calls have id (some providers require it)
  const zedDeferred = provider === "zed";
  const geminiFamily = isGeminiFamilyTarget(targetFormat, model);
  if (!zedDeferred) ensureToolCallIds(result, { preserveIds: geminiFamily });

  // Kiro performs stricter source-aware reconciliation after session replay.
  // The generic helper inserts OpenAI `role: tool` messages, which a direct
  // Claude→Kiro translator cannot consume and which cannot repair partial
  // parallel tool results.
  if (targetFormat !== FORMATS.KIRO && !geminiFamily && !zedDeferred) {
    fixMissingToolResponses(result);
  }

  // Capture thinking intent from the original (pre-translation) body, before any
  // format conversion strips/renames the fields. Applied after translation.
  const thinkingIntent = captureThinking(result);

  // Capture session id from the original body (envelope still intact, e.g. antigravity request.sessionId)
  const clientSessionId = captureSessionId(result, credentials, connectionId, targetFormat);
  // Expose to downstream translators (gemini-cli/antigravity envelopes) that run after envelope is stripped
  if (credentials) credentials._clientSessionId = clientSessionId;
  const conversationId = captureConversationId(result, credentials);
  if (credentials) {
    if (serverPartsTenant === undefined) delete credentials._serverPartsTenant;
    else credentials._serverPartsTenant = serverPartsTenant ?? null;
    credentials._geminiServerPartsSessionId = serverPartsTenant && conversationId
      ? JSON.stringify([serverPartsTenant, conversationId])
      : null;
  }

  let sourceToolNameMap = null;

  const translationOptions = {
    preserveCacheControl: targetFormat === FORMATS.OPENAI && !!PROVIDERS[provider]?.quirks?.preserveCacheControl,
    // Real output ceiling for this provider+model, threaded to the Claude→OpenAI
    // leg so adjustMaxTokens caps at it instead of the conservative 64000 default
    // (mirrors openai-to-claude). Undefined falls back to that default.
    modelMaxOutput: getCapabilitiesForModel(provider, model).maxOutput || undefined,
  };

  let responsesTools;
  // If same format, skip translation steps
  if (sourceFormat !== targetFormat) {
    // Direct route: if a translator is registered for this exact source:target
    // pair, use it instead of pivoting through OpenAI. This is lossless for
    // pairs like claude:kiro (avoids the claude->openai->kiro double-hop).
    const directFn = requestRegistry.get(`${sourceFormat}:${targetFormat}`);
    if (directFn) {
      result = directFn(model, result, stream, credentials, translationOptions);
      if (!result) return null;
      if (result._toolNameMap instanceof Map) sourceToolNameMap = result._toolNameMap;
    } else {
      // Step 1: source -> openai (if source is not openai)
      if (sourceFormat !== FORMATS.OPENAI) {
        const toOpenAI = requestRegistry.get(`${sourceFormat}:${FORMATS.OPENAI}`);
        if (toOpenAI) {
          result = toOpenAI(model, result, stream, credentials, translationOptions);
          if (!result) return null;
          if (sourceFormat === FORMATS.OPENAI_RESPONSES) responsesTools = result;
          // Log OpenAI intermediate format
          reqLogger?.logOpenAIRequest?.(result);
        }
      }
      if (result._toolNameMap instanceof Map) sourceToolNameMap = result._toolNameMap;

      // Step 2: openai -> target (if target is not openai)
      if (targetFormat !== FORMATS.OPENAI) {
        const fromOpenAI = requestRegistry.get(`${FORMATS.OPENAI}:${targetFormat}`);
        if (fromOpenAI) {
          result = fromOpenAI(model, result, stream, credentials);
        }
      }
    }
  }

  // Normalize thinking to the target provider-native format (config-driven, capability-aware).
  // Kiro's GenerateAssistantResponse request does not accept the generic top-level
  // `thinking` field; its translators map thinking intent to KAS-compatible
  // systemPrompt/additionalModelRequestFields instead.
  const kiroThinkingMappedByTranslator =
    targetFormat === FORMATS.KIRO &&
    (sourceFormat === FORMATS.OPENAI || sourceFormat === FORMATS.CLAUDE);
  if (!kiroThinkingMappedByTranslator) {
    applyThinking(targetFormat, model, result, provider, thinkingIntent, { preserveResponsesOptions: targetFormat === FORMATS.OPENAI_RESPONSES });
  }

  if (sourceFormat !== targetFormat && targetFormat === FORMATS.GEMINI && provider === "aistudio") {
    result = adaptAIStudioStructuredOutput(result);
  }

  // Hosted web_search (Codex Responses tools): supported models on the
  // generateContent API declare server-side invocations in model capabilities.
  // Send a googleSearch tool entry plus
  // toolConfig.includeServerSideToolInvocations. Antigravity/Gemini-CLI share the
  // Cloud Code internal API which rejects that combination, and Vertex is
  // unverified, so the flag is consumed without effect for them. The internal
  // marker must never reach a provider body.
  if (sourceFormat !== targetFormat && result && typeof result === "object") {
    const wantsWebSearch = result._webSearch === true && !clientDisablesTools;
    delete result._webSearch;
    const webSearchEnabled = wantsWebSearch && targetFormat === FORMATS.GEMINI && (provider === "gemini" || provider === "aistudio")
      && getCapabilitiesForModel(provider, stripThinkingSuffix(String(model ?? ""))).serverSideToolInvocations === true;
    if (wantsWebSearch && targetFormat === FORMATS.GEMINI && provider === "gemini-web2api") {
      result.tools = [...(Array.isArray(result.tools) ? result.tools : []), { googleSearch: {} }];
    }
    if (webSearchEnabled) {
      result.tools = [...(Array.isArray(result.tools) ? result.tools : []), { googleSearch: {} }];
      result.toolConfig = {
        ...(result.toolConfig && typeof result.toolConfig === "object" && !Array.isArray(result.toolConfig) ? result.toolConfig : {}),
        includeServerSideToolInvocations: true,
      };
    } else if (isGeminiFamilyTarget(targetFormat, model)) {
      // The replay helper inserts stored server-side parts for any Gemini-family
      // history, but only a web-search-enabled upstream can accept them. A fallback
      // target (or a request without the web_search tool) must not receive them.
      for (const contents of [result.contents, result.request?.contents]) {
        if (!Array.isArray(contents)) continue;
        for (const entry of contents) {
          if (Array.isArray(entry?.parts)) {
            entry.parts = entry.parts.filter(part => !(part && (part.toolCall || part.toolResponse)));
          }
        }
        for (let i = contents.length - 1; i >= 0; i--) {
          if (Array.isArray(contents[i]?.parts) && contents[i].parts.length === 0) contents.splice(i, 1);
        }
      }
    }
  }

  // Always normalize to clean OpenAI format when target is OpenAI
  // This handles hybrid requests (e.g., OpenAI messages + Claude tools)
  if (targetFormat === FORMATS.OPENAI) {
    result = filterToOpenAIFormat(result, translationOptions);
  }

  // Final step: prepare request for Claude format endpoints
  if (targetFormat === FORMATS.CLAUDE) {
    const apiKey = credentials?.accessToken || credentials?.apiKey || null;
    result = prepareClaudeRequest(result, provider, apiKey, connectionId, credentials?.rawHeaders, clientSessionId, claudeBinding);
    if (Array.isArray(result?.messages)) result.messages = ensureTrailingUserTurn(result.messages, clientLastRole);
  }

  // Claude cloaking: rename client tools with CLAUDE_TOOL_SUFFIX (anti-ban)
  // quirk: only providers flagged cloakToolsOnOAuth, and only with an OAuth token
  if (PROVIDERS[provider]?.quirks?.cloakToolsOnOAuth) {
    const apiKey = credentials?.accessToken || credentials?.apiKey || null;
    if (apiKey?.includes("sk-ant-oat")) {
      const { body: cloakedBody, toolNameMap } = cloakClaudeTools(result);
      result = cloakedBody;
      if (toolNameMap?.size > 0) {
        const merged = result._toolNameMap instanceof Map ? result._toolNameMap : new Map();
        for (const [key, value] of toolNameMap) merged.set(key, value);
        result._toolNameMap = merged;
      }
    }
  }

  if (sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat === FORMATS.OPENAI_RESPONSES
    && !shouldPreserveNativeResponsesNamespaces(provider, targetFormat, credentials)) {
    const flattened = flattenResponsesNamespaces(result);
    if (flattened.toolNameMap.size > 0) {
      result = flattened.body;
      const merged = result._toolNameMap instanceof Map ? result._toolNameMap : new Map();
      for (const [key, value] of flattened.toolNameMap) merged.set(key, value);
      result._toolNameMap = merged;
    }
  }

  // Meta's Responses executor accepts only a subset of the Codex tool
  // dialect: `search_content_types` is rejected on every search tool shape
  // and `custom` tools outright. Rewrite both into the accepted forms for
  // every Muse credential (the API-key lane reaches the same endpoint);
  // the converted custom identities ride _customToolNames to the response
  // restorers, under their wire names.
  //
  // Muse Code subscription attestation additionally rejects builtin names
  // carrying foreign schemas. Rename client function/custom tools after
  // conversion to Responses; the shared restorer uses the same per-request
  // map on every response path.
  if (provider === "muse" && targetFormat === FORMATS.OPENAI_RESPONSES) {
    const normalized = normalizeMuseResponsesTools(result);
    result = normalized.body;
    let museCustomToolNames = normalized.customToolNames;
    if (isMuseCodeSubscription(credentials)) {
      const { body: cloakedBody, toolNameMap } = cloakMuseTools(result);
      result = cloakedBody;
      if (toolNameMap?.size > 0) {
        const merged = result._toolNameMap instanceof Map ? result._toolNameMap : new Map();
        for (const [key, value] of toolNameMap) merged.set(key, value);
        result._toolNameMap = merged;
        if (museCustomToolNames.size > 0) {
          const aliasByOriginal = new Map([...toolNameMap].map(([alias, original]) => [original, alias]));
          museCustomToolNames = new Set([...museCustomToolNames].map(key => aliasByOriginal.get(key) ?? key));
        }
      }
    }
    if (museCustomToolNames.size > 0) {
      result._customToolNames = [...new Set([...(result._customToolNames || []), ...museCustomToolNames])];
    }
    // Meta answers namespace calls flattened ("collaboration.spawn_agent",
    // no namespace field); the descriptors let the shared restorer split
    // them back into name + namespace on every response path.
    if (normalized.namespaceToolNames?.size > 0) {
      const merged = result._toolNameMap instanceof Map ? result._toolNameMap : new Map();
      for (const [dotted, descriptor] of normalized.namespaceToolNames) {
        if (!merged.has(dotted)) merged.set(dotted, descriptor);
      }
      reserveMuseTopLevelToolNames(result, normalized.namespaceToolNames, merged);
      result._toolNameMap = merged;
    }
    if (result._toolNameMap instanceof Map && result._toolNameMap.size > 0) {
      reserveMuseTopLevelToolNames(result, result._toolNameMap, result._toolNameMap);
    }
  }

  if (sourceToolNameMap) {
    const targetMap = result._toolNameMap instanceof Map ? result._toolNameMap : null;
    const merged = new Map();
    if (targetMap) for (const [key, value] of targetMap) merged.set(key, value);
    for (const [key, value] of sourceToolNameMap) {
      if (value !== null && typeof value === "object") merged.set(key, value);
      else if (!merged.has(key)) merged.set(key, value);
    }
    if (merged.size > 0) result._toolNameMap = merged;
  }

  // Antigravity cloaking disabled
  // if (provider === FORMATS.ANTIGRAVITY && body.userAgent !== FORMATS.ANTIGRAVITY) {
  //   const { cloakedBody, toolNameMap } = AntigravityExecutor.cloakTools(result);
  //   result = cloakedBody;
  //   if (toolNameMap?.size > 0) {
  //     result._toolNameMap = toolNameMap;
  //   }
  // }

  // Keep Responses metadata through provider renames without replacing their aliases.
  if (result && responsesTools) {
    const namespaces = responsesTools._toolNameMap?.get(RESPONSES_NAMESPACES);
    if (namespaces) (result._toolNameMap ??= new Map()).set(RESPONSES_NAMESPACES, namespaces);
    if (responsesTools._customToolNames) result._customToolNames = responsesTools._customToolNames;
  }
  return result;
}

// Translate response chunk: target -> openai -> source
export function translateResponse(targetFormat, sourceFormat, chunk, state) {
  ensureInitialized();
  // If same format, return as-is — except tool names may still be cloaked:
  // translateRequest() renames client tools for OAuth-cloaked Claude and Muse
  // Code providers even without format conversion, so streamed calls must be
  // restored here or the client sees a name it never declared.
  if (sourceFormat === targetFormat) {
    // Same-format (openai→openai) passthrough: the upstream chunk reaches the
    // client as-is. A fragment that opens a new tool-call index without an id
    // aborts strict OpenAI-compatible clients (#4992) — mint/reuse one first.
    if (state && chunk && typeof chunk === "object") {
      if (!state.streamToolCallIds) state.streamToolCallIds = new Map();
      ensureStreamToolCallIds(chunk, state.streamToolCallIds);
    }
    return [restoreToolNames(decloakStreamChunk(chunk, state?.toolNameMap), state?.toolNameMap)];
  }

  // Restore OpenCode names once, before custom tool detection and argument validation.
  let outputNameMap = state?.toolNameMap;
  if (state?.provider === opencode.id && outputNameMap?.size) {
    chunk = restoreToolNames(chunk, outputNameMap);
    outputNameMap = null;
  }
  let results = [chunk];
  let openaiResults = null; // Store OpenAI intermediate results

  // Direct route: if a response translator is registered for this exact
  // target:source pair, use it instead of pivoting through OpenAI. Mirrors the
  // request-side direct route (e.g. kiro:claude — KiroExecutor already emits
  // OpenAI-shaped chunks, so this converts them straight to Claude SSE).
  const directFn = responseRegistry.get(`${targetFormat}:${sourceFormat}`);
  if (directFn) {
    const converted = directFn(chunk, state);
    const directResults = converted ? (Array.isArray(converted) ? converted : [converted]) : [];
    return restoreToolNames(directResults, outputNameMap);
  }

  // Step 1: target -> openai (if target is not openai)
  if (targetFormat !== FORMATS.OPENAI) {
    const toOpenAI = responseRegistry.get(`${targetFormat}:${FORMATS.OPENAI}`);
    if (toOpenAI) {
      results = [];
      const converted = toOpenAI(chunk, state);
      if (converted) {
        results = Array.isArray(converted) ? converted : [converted];
        openaiResults = results; // Store OpenAI intermediate
      }
    }
  }

  // Step 2: openai -> source (if source is not openai)
  if (sourceFormat !== FORMATS.OPENAI) {
    const fromOpenAI = responseRegistry.get(`${FORMATS.OPENAI}:${sourceFormat}`);
    if (fromOpenAI) {
      const finalResults = [];
      for (const r of results) {
        const converted = fromOpenAI(r, state);
        if (converted) {
          finalResults.push(...(Array.isArray(converted) ? converted : [converted]));
        }
      }
      results = finalResults;
    }
  }

  results = restoreToolNames(results, outputNameMap);

  // Attach OpenAI intermediate results for logging
  if (openaiResults && sourceFormat !== FORMATS.OPENAI && targetFormat !== FORMATS.OPENAI) {
    results._openaiIntermediate = openaiResults;
  }

  return results;
}

// Check if translation needed
export function needsTranslation(sourceFormat, targetFormat) {
  return sourceFormat !== targetFormat;
}

// Initialize state for streaming response based on format
export function initState(sourceFormat) {
  // Base state for all formats
  const base = {
    messageId: null,
    model: null,
    textBlockStarted: false,
    thinkingBlockStarted: false,
    inThinkingBlock: false,
    currentBlockIndex: null,
    toolCalls: new Map(),
    // Tool-call ids already emitted to the client, keyed by tool-call index.
    // A fragment that opens a NEW index without an id breaks strict
    // OpenAI-compatible clients (#4992).
    streamToolCallIds: new Map(),
    finishReason: null,
    finishReasonSent: false,
    usage: null,
    contentBlockIndex: -1
  };

  // Add openai-responses specific fields
  if (sourceFormat === FORMATS.OPENAI_RESPONSES) {
    return {
      ...base,
      seq: 0,
      responseId: `resp_${Date.now()}`,
      created: Math.floor(Date.now() / 1000),
      started: false,
      msgTextBuf: {},
      msgItemAdded: {},
      msgContentAdded: {},
      msgItemDone: {},
      reasoningId: "",
      reasoningIndex: -1,
      reasoningBuf: "",
      reasoningPartAdded: false,
      reasoningDone: false,
      inThinking: false,
      funcArgsBuf: {},
      funcNames: {},
      funcCallIds: {},
      funcItemAdded: {},
      funcArgsDone: {},
      funcItemDone: {},
      customToolNames: new Set(),
      // Chat Completions usage for response.completed. Not state.usage: other translators in
      // the same pipeline overwrite that in their own shapes.
      responsesUsage: null,
      // finish_reason arrived before usage; response.completed waits for the usage chunk.
      completionPending: false,
      completedSent: false
    };
  }

  return base;
}

// Kept for backward compatibility; translators are already registered at import time.
export function initTranslators() {
  ensureInitialized();
}

// Static side-effect imports: each module calls register() at load (works in ESM + bundler).
import "./request/claude-to-openai.js";
import "./request/openai-to-claude.js";
import "./request/gemini-to-openai.js";
import "./request/openai-to-gemini.js";
import "./request/openai-to-vertex.js";
import "./request/antigravity-to-openai.js";
import "./request/openai-responses.js";
import "./request/openai-to-kiro.js";
import "./request/openai-to-cursor.js";
import "./request/openai-to-ollama.js";
import "./request/openai-to-commandcode.js";
import "./request/claude-to-kiro.js";
import "./response/claude-to-openai.js";
import "./response/openai-to-claude.js";
import "./response/gemini-to-openai.js";
import "./response/openai-to-antigravity.js";
export { responsesToolCalls } from "./response/openai-responses.js";
import "./response/kiro-to-openai.js";
import "./response/cursor-to-openai.js";
import "./response/ollama-to-openai.js";
import "./response/commandcode-to-openai.js";
import "./response/kiro-to-claude.js";
