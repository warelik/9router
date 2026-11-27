// Gemini helper functions for translator

import { safeParseJSON } from "../concerns/json.js";
import { DEFAULT_IMAGE_MIME, OPENAI_BLOCK, RESPONSES_ITEM, GEMINI_ROLE } from "../schema/index.js";
import { isGemini4Model } from "../../providers/capabilities.js";
import { FILE_EXTENSION_MIME, GEMINI_DEFAULT_FILE_MIME_TYPE, SCHEMA_MAP_KEYS, SCHEMA_ARRAY_KEYS, SCHEMA_SINGLE_KEYS,
  PROTO_SCHEMA_TYPES, LEGACY_PROTO_SCHEMA_KEYS } from "../../config/runtimeConfig.js";

// Unsupported JSON Schema constraints that should be removed for Antigravity
export const UNSUPPORTED_SCHEMA_CONSTRAINTS = [
  // Basic constraints (not supported by Gemini API)
  "minLength", "maxLength", "exclusiveMinimum", "exclusiveMaximum",
  "minItems", "maxItems", "format", "multipleOf",
  // Array keywords the Gemini schema proto has no field for. Agent tool
  // schemas set these routinely, and one occurrence rejects the whole request
  // with "Unknown name ...: Cannot find field".
  "uniqueItems", "contains",
  // 2020-12 keywords with no Gemini equivalent
  "unevaluatedProperties", "unevaluatedItems", "contentSchema",
  // Tuple-array keywords; converted to items first, leftovers stripped
  "prefixItems", "additionalItems",
  // Claude rejects these in VALIDATED mode
  "default", "examples",
  // JSON Schema meta keywords
  "$schema", "$defs", "definitions", "const", "$ref", "$comment",
  // Annotation keywords (rejected by Gemini/Antigravity - e.g. MCP tool schemas set these)
  "deprecated", "readOnly", "writeOnly",
  // Object validation keywords (not supported)
  "additionalProperties", "propertyNames", "patternProperties", "enumDescriptions",
  // Complex schema keywords (handled by flattenAnyOfOneOf/mergeAllOf)
  "anyOf", "oneOf", "allOf", "not",
  // Dependency keywords (not supported)
  "dependencies", "dependentSchemas", "dependentRequired",
  // Other unsupported keywords
  "title", "optional", "~optional", "deprecated", "if", "then", "else", "contentMediaType", "contentEncoding",
  // UI/Styling properties (from Cursor tools - NOT JSON Schema standard)
  "cornerRadius", "fillColor", "fontFamily", "fontSize", "fontWeight",
  "gap", "padding", "strokeColor", "strokeThickness", "textColor",
  // Non-standard annotation/error keywords used by some MCP tool schemas (#4283).
  // Gemini's schema proto has no field for these and rejects the whole request with
  // "Unknown name X: Cannot find field" if any nested schema node carries them.
  "errorMessage", "errorMessages", "x-errorMessage", "x-errorMessages",
  "markdownDescription", "x-intellij-html-description",
  "x-taplo-info", "x-taplo", "doNotSuggest", "suggestSortText",
  "minProperties", "maxProperties"
];

// Default safety settings
export const DEFAULT_SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "OFF" }
];

function remoteImageMimeType(url) {
  let pathname;
  try { pathname = new URL(url).pathname.toLowerCase(); }
  catch { return DEFAULT_IMAGE_MIME; }
  if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "image/jpeg";
  if (pathname.endsWith(".webp")) return "image/webp";
  if (pathname.endsWith(".gif")) return "image/gif";
  if (pathname.endsWith(".bmp")) return "image/bmp";
  return DEFAULT_IMAGE_MIME;
}

function fileMimeType(filename, explicit) {
  if (typeof explicit === "string" && explicit.includes("/")) return explicit;
  const ext = typeof filename === "string" ? filename.split(".").pop().toLowerCase() : "";
  const mime = FILE_EXTENSION_MIME[ext];
  return typeof mime === "string" ? mime : undefined;
}
function dataUrlToInlinePart(url) {
  const commaIndex = url.indexOf(",");
  if (commaIndex === -1) return null;
  const mimeType = url.substring(5, commaIndex).split(";")[0];
  return { inlineData: { mime_type: mimeType, data: url.substring(commaIndex + 1) } };
}
function appendFilePart(parts, file) {
  if (!file || typeof file !== "object") return;
  const mime = fileMimeType(file.filename, file.mime_type || file.mimeType);
  const data = file.file_data;
  if (typeof data === "string" && data.startsWith("data:")) { const part = dataUrlToInlinePart(data); if (part) parts.push(part); }
  else if (typeof data === "string" && /^https?:\/\//.test(data)) parts.push({ fileData: { fileUri: data, ...(mime ? { mimeType: mime } : {}) } });
  else if (typeof data === "string" && data) parts.push({ inlineData: { mime_type: mime || GEMINI_DEFAULT_FILE_MIME_TYPE, data } });
  else if (typeof file.file_url === "string" && /^https?:\/\//.test(file.file_url)) parts.push({ fileData: { fileUri: file.file_url, ...(mime ? { mimeType: mime } : {}) } });
}

// Convert OpenAI content to Gemini parts
export function convertOpenAIContentToParts(content) {
  const parts = [];

  if (typeof content === "string") {
    parts.push({ text: content });
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (item.type === OPENAI_BLOCK.TEXT) {
        parts.push({ text: item.text });
      } else if (item.type === OPENAI_BLOCK.IMAGE_URL && item.image_url?.url?.startsWith("data:")) {
        const url = item.image_url.url;
        const commaIndex = url.indexOf(",");
        if (commaIndex !== -1) {
          const mimePart = url.substring(5, commaIndex); // skip "data:"
          const data = url.substring(commaIndex + 1);
          const mimeType = mimePart.split(";")[0];

          parts.push({
            inlineData: { mime_type: mimeType, data: data }
          });
        }
      } else if (item.type === OPENAI_BLOCK.IMAGE_URL && item.image_url?.url && (item.image_url.url.startsWith("http://") || item.image_url.url.startsWith("https://"))) {
        parts.push({
          fileData: { fileUri: item.image_url.url, mimeType: remoteImageMimeType(item.image_url.url) }
        });
      } else if (item.type === OPENAI_BLOCK.INPUT_AUDIO && item.input_audio?.data) {
        const format = item.input_audio.format || "wav";
        const mimeType = format === "mp3" ? "audio/mpeg" : `audio/${format}`;
        parts.push({
          inlineData: { mime_type: mimeType, data: item.input_audio.data }
        });
      } else if (item.type === OPENAI_BLOCK.AUDIO_URL && item.audio_url?.url?.startsWith("data:")) {
        const url = item.audio_url.url;
        const commaIndex = url.indexOf(",");
        if (commaIndex !== -1) {
          const mimePart = url.substring(5, commaIndex);
          const data = url.substring(commaIndex + 1);
          const mimeType = mimePart.split(";")[0];
          parts.push({
            inlineData: { mime_type: mimeType, data: data }
          });
        }
      } else if (item.type === OPENAI_BLOCK.FILE) {
        appendFilePart(parts, item.file);
      } else if (item.type === RESPONSES_ITEM.INPUT_FILE) {
        appendFilePart(parts, item);
      }
    }
  }

  return parts;
}

// Extract text content from OpenAI content
export function extractTextContent(content, separator = "") {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter(c => c.type === OPENAI_BLOCK.TEXT).map(c => c.text).join(separator);
  }
  return "";
}

// Try parse JSON safely (null fallback on parse error; re-export keeps legacy API)
export function tryParseJSON(str) {
  return safeParseJSON(str, null);
}

// Generate request ID
export function generateRequestId() {
  return `agent-${crypto.randomUUID()}`;
}

// Generate session ID (binary-compatible format: UUID + timestamp)
export function generateSessionId() {
  return crypto.randomUUID() + Date.now().toString();
}

// Generate project ID
export function generateProjectId() {
  const adjectives = ["useful", "bright", "swift", "calm", "bold"];
  const nouns = ["fuze", "wave", "spark", "flow", "core"];
  const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
  const noun = nouns[Math.floor(Math.random() * nouns.length)];
  return `${adj}-${noun}-${crypto.randomUUID().slice(0, 5)}`;
}

const GEMINI_SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const GEMINI_SCHEMA_FIELDS = new Set([
  "type", "description", "enum", "items", "properties", "required",
  "nullable", "minimum", "maximum", "pattern", "propertyOrdering",
]);

function isSchemaObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A properties map is a collection of child schemas, never a schema itself.
function forEachSubschema(schema, visit) {
  if (isSchemaObject(schema.properties)) Object.values(schema.properties).forEach(visit);
  if (isSchemaObject(schema.items)) visit(schema.items);
  for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
    if (Array.isArray(schema[key])) schema[key].forEach(visit);
  }
}

// Merge allOf schemas
function mergeAllOf(obj) {
  if (!isSchemaObject(obj)) return;

  if (obj.allOf && Array.isArray(obj.allOf)) {
    const merged = {};

    for (const item of obj.allOf) {
      if (!isSchemaObject(item)) continue;
      if (isSchemaObject(item.properties)) {
        merged.properties = { ...merged.properties, ...item.properties };
      }
      if (item.required && Array.isArray(item.required)) {
        if (!merged.required) merged.required = [];
        for (const req of item.required) {
          if (!merged.required.includes(req)) {
            merged.required.push(req);
          }
        }
      }
    }

    delete obj.allOf;
    if (merged.properties) obj.properties = { ...obj.properties, ...merged.properties };
    if (merged.required) obj.required = [...(Array.isArray(obj.required) ? obj.required : []), ...merged.required];
  }

  forEachSubschema(obj, mergeAllOf);
}

// Select best schema from anyOf/oneOf
function selectBest(items) {
  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let score = 0;
    const type = item.type;

    if (type === "object" || item.properties) {
      score = 3;
    } else if (type === "array" || item.items) {
      score = 2;
    } else if (type && type !== "null") {
      score = 1;
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  return bestIdx;
}

// Flatten anyOf/oneOf
function flattenAnyOfOneOf(obj) {
  if (!isSchemaObject(obj)) return;

  for (const keyword of ["anyOf", "oneOf"]) {
    if (!Array.isArray(obj[keyword])) continue;
    const nonNullSchemas = obj[keyword].filter(s => isSchemaObject(s) && s.type !== "null");
    if (nonNullSchemas.length > 0) {
      const bestIdx = selectBest(nonNullSchemas);
      const selected = nonNullSchemas[bestIdx];
      delete obj[keyword];
      for (const [key, value] of Object.entries(selected)) {
        if (key !== "__proto__") obj[key] = value;
      }
    }
  }

  forEachSubschema(obj, flattenAnyOfOneOf);
}

// Flatten type arrays
function flattenTypeArrays(obj) {
  if (!isSchemaObject(obj)) return;

  if (obj.type && Array.isArray(obj.type)) {
    const nonNullTypes = obj.type.filter(t => t !== "null");
    if (nonNullTypes.length === 0) {
      obj.type = "string";
    } else if (nonNullTypes.length === 1) {
      obj.type = nonNullTypes[0];
    } else {
      // Multiple types: choose best fitting type (prefer structural clues then string over boolean/number)
      if (obj.properties && nonNullTypes.includes("object")) {
        obj.type = "object";
      } else if (obj.items && typeof obj.items === "object" && Object.keys(obj.items).length > 0 && obj.items.type && nonNullTypes.includes("array")) {
        obj.type = "array";
      } else if (nonNullTypes.includes("string")) {
        obj.type = "string";
      } else if (nonNullTypes.includes("number")) {
        obj.type = "number";
      } else if (nonNullTypes.includes("integer")) {
        obj.type = "integer";
      } else if (nonNullTypes.includes("boolean")) {
        obj.type = "boolean";
      } else {
        obj.type = nonNullTypes[0];
      }
    }
  }

  forEachSubschema(obj, flattenTypeArrays);
}

// Convert prefixItems (tuple validation) to items — Gemini cannot express tuples,
// and a type:"array" schema without items is rejected with "missing field"
function convertPrefixItems(obj) {
  if (!isSchemaObject(obj)) return;

  if (Array.isArray(obj.prefixItems) && obj.prefixItems.length > 0) {
    const variants = obj.prefixItems.filter(s => isSchemaObject(s) && s.type !== "null");
    if (!obj.items && variants.length === 1) {
      obj.items = variants[0];
    } else if (!obj.items && variants.length > 1) {
      obj.items = { anyOf: variants };
    }
    delete obj.prefixItems;
  }

  forEachSubschema(obj, convertPrefixItems);
}

function finalizeGeminiSchema(schema) {
  const enumValues = Array.isArray(schema.enum) ? schema.enum : schema.const !== undefined ? [schema.const] : null;
  const type = typeof schema.type === "string" ? schema.type.toLowerCase() : "";
  const empty = Object.keys(schema).every((key) => !GEMINI_SCHEMA_FIELDS.has(key));
  const resolvedType = GEMINI_SCHEMA_TYPES.has(type) ? type
    : isSchemaObject(schema.properties) ? "object"
    : isSchemaObject(schema.items) ? "array"
    : enumValues ? "string"
    : empty ? "object" : "string";
  if (!GEMINI_SCHEMA_TYPES.has(type)) schema.type = resolvedType;

  for (const key of Object.keys(schema)) {
    if (!GEMINI_SCHEMA_FIELDS.has(key)) delete schema[key];
  }
  if (typeof schema.description !== "string") delete schema.description;
  if (typeof schema.nullable !== "boolean") delete schema.nullable;
  if (resolvedType === "string" && enumValues?.length) schema.enum = enumValues.map(String);
  else delete schema.enum;
  if (resolvedType !== "string" || typeof schema.pattern !== "string") delete schema.pattern;
  if (!["number", "integer"].includes(resolvedType) || !Number.isFinite(schema.minimum)) delete schema.minimum;
  if (!["number", "integer"].includes(resolvedType) || !Number.isFinite(schema.maximum)) delete schema.maximum;

  if (resolvedType === "array") {
    if (!isSchemaObject(schema.items) || !Object.keys(schema.items).length) schema.items = { type: "string" };
    finalizeGeminiSchema(schema.items);
  } else {
    delete schema.items;
  }

  if (resolvedType !== "object") {
    delete schema.properties;
    delete schema.required;
    delete schema.propertyOrdering;
    return;
  }

  const properties = isSchemaObject(schema.properties) ? schema.properties : {};
  for (const [name, child] of Object.entries(properties)) {
    if (isSchemaObject(child)) finalizeGeminiSchema(child);
    else properties[name] = { type: "string" };
  }

  if (!Object.keys(properties).length) {
    schema.properties = {
      reason: { type: "string", description: "Brief explanation of why you are calling this tool" },
    };
    schema.required = ["reason"];
    delete schema.propertyOrdering;
    return;
  }

  for (const field of ["required", "propertyOrdering"]) {
      const names = Array.isArray(schema[field]) ? schema[field] : [];
      const valid = [...new Set(names.filter((name) => typeof name === "string" && Object.hasOwn(properties, name)))];
    if (valid.length) schema[field] = valid;
    else delete schema[field];
  }
}

export function cleanJSONSchemaForAntigravity(schema) {
  if (!isSchemaObject(schema)) return schema;
  mergeAllOf(schema);
  convertPrefixItems(schema);
  flattenAnyOfOneOf(schema);
  flattenTypeArrays(schema);
  finalizeGeminiSchema(schema);
  return schema;
}

// Gemini / Cloud Code treat a `$ref` key inside functionResponse.response as a
// pointer to functionResponse.parts and reject the request with
// "The referenced name `#/$defs/...` in function_response.response does not match
// to a display_name in the function_response.parts". Tool results that carry a
// JSON Schema / OpenAPI document (webfetch, read, MCP) hit this, so rename the key.

function eachChildSchema(node, fn) {
  for (const key of Object.keys(node)) {
    if (SCHEMA_MAP_KEYS.has(key)) {
      const map = node[key];
      if (map && typeof map === "object" && !Array.isArray(map)) {
        for (const child of Object.values(map)) {
          if (child && typeof child === "object") fn(child);
        }
      }
    } else if (SCHEMA_ARRAY_KEYS.has(key)) {
      if (Array.isArray(node[key])) {
        for (const child of node[key]) {
          if (child && typeof child === "object") fn(child);
        }
      }
    } else if (SCHEMA_SINGLE_KEYS.has(key)) {
      const child = node[key];
      if (child && typeof child === "object" && !Array.isArray(child)) fn(child);
    }
  }
}

export function lowerProtoSchemaTypes(schema) {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) { for (const item of schema) lowerProtoSchemaTypes(item); return schema; }
  if (typeof schema.type === "string" && PROTO_SCHEMA_TYPES.has(schema.type)) schema.type = schema.type.toLowerCase();
  eachChildSchema(schema, lowerProtoSchemaTypes);
  return schema;
}
export function isLegacyGeminiSchema(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  for (const key of Object.keys(schema)) if (!LEGACY_PROTO_SCHEMA_KEYS.has(key)) return false;
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.every(v => typeof v === "string"))) return false;
  if (schema.properties !== undefined) { if (typeof schema.properties !== "object" || schema.properties === null || Array.isArray(schema.properties)) return false; for (const child of Object.values(schema.properties)) if (!isLegacyGeminiSchema(child)) return false; }
  if (schema.items !== undefined && !isLegacyGeminiSchema(schema.items)) return false; return true;
}
export function adaptAIStudioStructuredOutput(body) {
  if (!body || typeof body !== "object") return body;
  const key = body.generation_config ? "generation_config" : "generationConfig"; const generation = body[key]; const schema = generation?.responseJsonSchema ?? generation?.response_json_schema; const mime = generation?.responseMimeType ?? generation?.response_mime_type;
  const conflictingAliases = generation && ((Object.hasOwn(generation, "responseJsonSchema") && Object.hasOwn(generation, "response_json_schema")) || (Object.hasOwn(generation, "responseMimeType") && Object.hasOwn(generation, "response_mime_type")));
  if (!conflictingAliases && schema !== undefined && mime === "application/json" && !generation.responseFormat && !generation.response_format && !generation.responseSchema && !generation.response_schema) { const mapped = { ...generation, responseFormat: { text: { mimeType: "APPLICATION_JSON", schema } } }; delete mapped.responseJsonSchema; delete mapped.response_json_schema; delete mapped.responseMimeType; delete mapped.response_mime_type; return { ...body, [key]: mapped }; }
  return body;
}

export const GEMINI_RESERVED_RESPONSE_KEYS = { "$ref": "_ref" };

// Recursively rename reserved keys in a tool-result payload (arrays/objects only)
export function sanitizeFunctionResponsePayload(value) {
  if (Array.isArray(value)) return value.map(sanitizeFunctionResponsePayload);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[GEMINI_RESERVED_RESPONSE_KEYS[key] ?? key] = sanitizeFunctionResponsePayload(val);
  }
  return out;
}

// Return the part with a sanitized functionResponse.response (same reference when untouched)
function sanitizeFunctionResponsePart(part) {
  const response = part?.functionResponse?.response;
  if (!response || typeof response !== "object") return part;
  return { ...part, functionResponse: { ...part.functionResponse, response: sanitizeFunctionResponsePayload(response) } };
}

// Gemini 4 rejects a merged user turn whose last part is not a functionResponse (#4802)
function moveFunctionResponsesLast(parts) {
  const responses = parts.filter(p => p.functionResponse);
  if (!responses.length) return parts;
  return [...parts.filter(p => !p.functionResponse), ...responses];
}

// Merge adjacent same-role messages, strip empty parts, ensure initial and terminal user turns
export function normalizeGeminiContents(contents, modelOrOptions = null, extraOptions = {}) {
  const optionsObject = modelOrOptions && typeof modelOrOptions === "object" && Object.hasOwn(modelOrOptions, "synthesizeTerminalToolResponse");
  const model = optionsObject ? null : modelOrOptions; const options = optionsObject ? modelOrOptions : extraOptions; const synthesizeTerminalToolResponse = options?.synthesizeTerminalToolResponse ?? true; const frLast = isGemini4Model(model); const out = [];
  for (const c of contents || []) { if (!c?.role || !Array.isArray(c.parts)) continue; const parts = c.parts.filter(p => p && Object.keys(p).length > 0).map(sanitizeFunctionResponsePart); if (!parts.length) continue; const last = out.at(-1); if (last?.role === c.role) { last.parts.push(...parts); if (frLast) last.parts = moveFunctionResponsesLast(last.parts); } else out.push({ ...c, parts: [...parts] }); }
  if (out.length && out[0].role !== "user") out.unshift({ role: "user", parts: [{ text: "..." }] });
  if (out.length && out.at(-1).role === "model") { const fnCalls = (out.at(-1).parts || []).filter(p => p && p.functionCall); if (fnCalls.length) { if (synthesizeTerminalToolResponse) out.push({ role: GEMINI_ROLE.USER, parts: fnCalls.map(p => { const call = p.functionCall || {}; const fr = { name: call.name || "tool", response: { result: "Continue." } }; if (call.id) fr.id = call.id; return { functionResponse: fr }; }) }); } else out.push({ role: "user", parts: [{ text: "Continue." }] }); }
  return out;
}
