import { createHash } from "node:crypto";
import { SERVER_PARTS_PREFIX } from "../config/defaultThinkingSignature.js";
import { makeKv } from "../../src/lib/db/helpers/kvStore.js";

const MAX_SIGNATURES = 2000;
const MAX_PERSISTED_SIGNATURES = 10_000;
const MEMORY_TTL_MS = 1000 * 60 * 60; // 1 hour
const PERSISTED_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const SCOPE = "gemini_thought_signatures";
const SIGNATURE = "signature";
const SERVER_PARTS = "serverParts";
const SIGNATURE_PREFIX = "signature:v2:";
const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;

const signatureKv = makeKv(SCOPE);
const memorySignatures = new Map();
let pruneCounter = 0;

/**
 * Model family that produced / will consume a signature. Antigravity serves Gemini and Claude
 * models behind the same API, and each backend only accepts its own signatures: a Claude
 * signature replayed to Gemini fails with 400 "Corrupted thought signature." (and vice versa).
 */
export function signatureFamily(model) {
  const m = typeof model === "string" ? model.toLowerCase() : "";
  if (!m) return null;
  if (m.includes("claude")) return "claude";
  if (m.includes("gemini")) return "gemini";
  return m;
}

function fingerprintCall(call) {
  if (!isNonEmptyString(call?.name) || !call.name.trim() || !call.args || typeof call.args !== "object") return null;
  const canonical = JSON.stringify([call.name, call.args], (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

// Legacy entries lack a family and a call fingerprint.
function isCompatible(entry, family, fingerprint) {
  return (!entry.family || !family || entry.family === family)
    && (!entry.fingerprint || !fingerprint || entry.fingerprint === fingerprint);
}

function entryHasKind(key, entry, kind) {
  if (typeof entry?.signature !== "string") return false;
  if (entry.kind !== undefined) return entry.kind === kind;
  if (key.startsWith(SIGNATURE_PREFIX)) return false;
  return kind === (key.startsWith(SERVER_PARTS_PREFIX) ? SERVER_PARTS : SIGNATURE);
}

function signatureKey(toolCallId, sessionId) {
  if (!isNonEmptyString(toolCallId) || toolCallId.startsWith(SERVER_PARTS_PREFIX)) return null;
  const scope = isNonEmptyString(sessionId) ? sessionId : null;
  const digest = createHash("sha256").update(JSON.stringify([SIGNATURE, scope, toolCallId])).digest("hex");
  return `${SIGNATURE_PREFIX}${digest}`;
}

function legacyBareKey(toolCallId, sessionId) {
  // Old colon-delimited keys do not identify which part was the session.
  return !isNonEmptyString(sessionId) && !toolCallId.includes(":") ? toolCallId : null;
}

function pruneMemoryExpired() {
  const now = Date.now();
  for (const [key, value] of memorySignatures.entries()) {
    if (value.expiresAt <= now) {
      memorySignatures.delete(key);
    }
  }

  while (memorySignatures.size > MAX_SIGNATURES) {
    const oldestKey = memorySignatures.keys().next().value;
    if (!oldestKey) break;
    memorySignatures.delete(oldestKey);
  }
}

async function maybePrunePersisted() {
  pruneCounter++;
  if (pruneCounter % 100 !== 0) return;

  try {
    const all = await signatureKv.getAll();
    const keys = Object.keys(all);
    const now = Date.now();
    const expiredKeys = [];
    const valid = [];

    for (const k of keys) {
      const entry = all[k];
      if (!entry || typeof entry.signature !== "string" || (entry.expiresAt && entry.expiresAt <= now)) {
        expiredKeys.push(k);
      } else {
        valid.push({ key: k, createdAt: entry.createdAt || 0 });
      }
    }

    for (const k of expiredKeys) {
      await signatureKv.remove(k).catch(() => {});
    }

    if (valid.length > MAX_PERSISTED_SIGNATURES) {
      valid.sort((a, b) => b.createdAt - a.createdAt);
      const toRemove = valid.slice(MAX_PERSISTED_SIGNATURES);
      for (const item of toRemove) {
        await signatureKv.remove(item.key).catch(() => {});
      }
    }
  } catch {
    // Fail-open
  }
}

function putEntry(key, kind, signature, model, call) {
  if (!key || !isNonEmptyString(signature)) return;
  const now = Date.now();
  const entry = { kind, signature, family: signatureFamily(model), fingerprint: fingerprintCall(call) };
  pruneMemoryExpired();
  memorySignatures.set(key, { ...entry, expiresAt: now + MEMORY_TTL_MS });
  signatureKv.set(key, { ...entry, createdAt: now, expiresAt: now + PERSISTED_TTL_MS }).catch(() => {});
  maybePrunePersisted().catch(() => {});
}

function getMemoryEntry(key, kind) {
  if (!key) return null;
  const entry = memorySignatures.get(key);
  return entryHasKind(key, entry, kind) ? entry : null;
}

async function getPersistedEntry(key, kind) {
  if (!key) return null;
  try {
    const entry = await signatureKv.get(key);
    if (!entryHasKind(key, entry, kind)) return null;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      signatureKv.remove(key).catch(() => {});
      return null;
    }
    memorySignatures.set(key, { ...entry, expiresAt: Date.now() + MEMORY_TTL_MS });
    return entry;
  } catch {
    return null;
  }
}

export function storeGeminiThoughtSignature(toolCallId, signature, sessionId = null, model = null, call = null) {
  putEntry(signatureKey(toolCallId, sessionId), SIGNATURE, signature, model, call);
}

export async function getGeminiThoughtSignature(toolCallId, sessionId = null, model = null, call = null) {
  const key = signatureKey(toolCallId, sessionId);
  if (!key) return null;
  pruneMemoryExpired();
  const legacy = legacyBareKey(toolCallId, sessionId);
  const entry = getMemoryEntry(key, SIGNATURE) ?? await getPersistedEntry(key, SIGNATURE)
    ?? getMemoryEntry(legacy, SIGNATURE) ?? await getPersistedEntry(legacy, SIGNATURE);
  return entry && isCompatible(entry, signatureFamily(model), fingerprintCall(call)) ? entry.signature : null;
}

// Translators are synchronous and only use RAM.
export function getGeminiThoughtSignatureSync(toolCallId, sessionId = null, model = null, call = null) {
  const key = signatureKey(toolCallId, sessionId);
  if (!key) return null;
  pruneMemoryExpired();
  const entry = getMemoryEntry(key, SIGNATURE) ?? getMemoryEntry(legacyBareKey(toolCallId, sessionId), SIGNATURE);
  return entry && isCompatible(entry, signatureFamily(model), fingerprintCall(call)) ? entry.signature : null;
}

/**
 * Conversation identity for turn signatures: everything stable that gives a turn its context -
 * the system instruction and, per part, roles, texts, tool call ids, tool names, call arguments, tool results
 * and inline data. Only what differs between a turn and its echo is left out: thought parts and
 * signatures. It is computed from the request that produced a turn and, later, from the history
 * preceding that turn in the next request, so both sides agree even though normalisation merges
 * messages.
 */
export function geminiTurnScope(contents, systemInstruction = null) {
  if (!Array.isArray(contents)) return null;
  const h = createHash("sha256");
  const put = (...items) => h.update(`${items.join("\u0001")}\u0000`);
  for (const p of systemInstruction?.parts || []) {
    if (typeof p?.text === "string" && p.text.trim()) put("sys", p.text.trim());
  }
  for (const c of contents) {
    for (const p of c?.parts || []) {
      if (p?.functionCall) put(c.role, "fc", p.functionCall.id ?? "", p.functionCall.name, JSON.stringify(p.functionCall.args ?? {}));
      else if (p?.functionResponse) put(c.role, "fr", p.functionResponse.id ?? "", p.functionResponse.name, JSON.stringify(p.functionResponse.response ?? {}));
      else if (p?.inlineData || p?.inline_data) put(c.role, "inline", JSON.stringify(p.inlineData || p.inline_data));
      else if (p?.fileData || p?.file_data) put(c.role, "file", JSON.stringify(p.fileData || p.file_data));
      else if (!p?.thought && typeof p?.text === "string" && p.text.trim()) put(c.role, "t", p.text.trim());
    }
  }
  return h.digest("hex");
}

/**
 * Signatures of assistant turns without a tool call. Clients echo the turn back as plain
 * reasoning/content text and never see the signature, so the turn is keyed by its text within
 * its conversation scope: `r` = reasoning (thought summary) text, `c` = visible answer text.
 * Both are stored when present so the lookup works for clients that drop either of them.
 * The same text in a different conversation prefix never matches.
 */
function turnKey(kind, text, scope) {
  const normalized = typeof text === "string" ? text.trim() : "";
  if (!normalized || !scope) return null;
  const digest = createHash("sha256").update(`${scope}\0${kind}\0${normalized}`).digest("hex");
  return `turn:${digest}`;
}

function scopedTurnKey(kind, text, scope, sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return null;
  const anchor = turnKey(kind, text, scope);
  return anchor ? `turn-scoped:${createHash("sha256").update(sessionId).update("\0").update(anchor).digest("hex")}` : null;
}

export function storeGeminiTurnSignature({ reasoning, content, scope, sessionId = null }, signature, model = null) {
  for (const key of [scopedTurnKey("r", reasoning, scope, sessionId), scopedTurnKey("c", content, scope, sessionId)]) {
    putEntry(key, SIGNATURE, signature, model);
  }
}

export function findGeminiTurnSignature({ reasoning, content, scope, sessionId = null }, model = null) {
  pruneMemoryExpired();
  const family = signatureFamily(model);
  for (const key of [scopedTurnKey("r", reasoning, scope, sessionId), scopedTurnKey("c", content, scope, sessionId)]) {
    const entry = getMemoryEntry(key, SIGNATURE);
    if (entry && isCompatible(entry, family)) return entry.signature;
  }
  return null;
}

// Server-side tool parts are plaintext conversation data: they are only ever addressed
// by session AND conversation scope AND anchor, never by the anchor alone.
function serverPartsKey(anchorId, sessionId, scope) {
  if (!isNonEmptyString(anchorId) || !isNonEmptyString(sessionId) || !isNonEmptyString(scope)) return null;
  return `${SERVER_PARTS_PREFIX}${createHash("sha256").update(JSON.stringify([sessionId, scope, anchorId])).digest("hex")}`;
}

function decodeServerParts(raw) {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Server-side tool parts (toolCall/toolResponse, e.g. googleSearch on Gemini 3) anchored to the
 * functionCall they precede. Stored as a JSON string so the shared KV prune keeps working.
 */
export function storeGeminiServerParts(anchorId, parts, sessionId = null, model = null, scope = null, call = null) {
  const key = serverPartsKey(anchorId, sessionId, scope);
  if (!key || !Array.isArray(parts) || parts.length === 0) return;
  putEntry(key, SERVER_PARTS, JSON.stringify(parts), model, call);
}

export function getGeminiServerPartsSync(anchorId, sessionId = null, model = null, scope = null, call = null) {
  const key = serverPartsKey(anchorId, sessionId, scope);
  if (!key) return null;
  pruneMemoryExpired();
  const entry = getMemoryEntry(key, SERVER_PARTS);
  return entry && isCompatible(entry, signatureFamily(model), fingerprintCall(call)) ? decodeServerParts(entry.signature) : null;
}

/**
 * Same anchoring as storeGeminiTurnSignature: a turn that ends in text has no call id, so the
 * parts are keyed by the turn's reasoning/content text inside its conversation scope.
 */
export function storeGeminiServerPartsForTurn({ reasoning, content, scope, sessionId = null }, parts, model = null) {
  for (const anchor of [turnKey("r", reasoning, scope), turnKey("c", content, scope)]) {
    storeGeminiServerParts(anchor, parts, sessionId, model, scope);
  }
}

export function findGeminiServerPartsForTurn({ reasoning, content, scope, sessionId = null }, model = null) {
  for (const anchor of [turnKey("r", reasoning, scope), turnKey("c", content, scope)]) {
    const parts = getGeminiServerPartsSync(anchor, sessionId, model, scope);
    if (parts) return parts;
  }
  return null;
}
