import crypto from "crypto";
import { MEMORY_CONFIG } from "../config/runtimeConfig.js";

const sessionStartStore = new Map();
const MAX_SESSION_STARTS = 5000;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function ensureUserMessageModelId(message, modelId) {
  if (message?.userInputMessage && !message.userInputMessage.modelId && modelId) {
    message.userInputMessage.modelId = modelId;
  }
  return message;
}

function ensureHistoryModelIds(history, modelId) {
  for (const item of history || []) {
    ensureUserMessageModelId(item, modelId);
  }
  return history;
}

function prefixUserMessage(message, contentPrefix, modelId) {
  const out = clone(message) || { userInputMessage: { content: "" } };
  if (!out.userInputMessage) out.userInputMessage = { content: "" };
  ensureUserMessageModelId(out, modelId);
  if (contentPrefix) {
    const content = out.userInputMessage.content || "";
    out.userInputMessage.content = content
      ? `${contentPrefix}\n\n${content}`
      : contentPrefix;
  }
  return out;
}

function findFirstUserIndex(history) {
  return history.findIndex((item) => item?.userInputMessage);
}

function hasToolResults(message) {
  return !!message?.userInputMessage?.userInputMessageContext?.toolResults?.length;
}

function canReplaceSessionStart(history, firstUserIndex) {
  return firstUserIndex === 0 && !hasToolResults(history[firstUserIndex]);
}

function fingerprintSessionStart(message) {
  const raw = clone(message?.userInputMessage) || {};
  delete raw.modelId;
  return crypto.createHash("sha256").update(JSON.stringify(raw)).digest("hex");
}

function isContextSummary(message) {
  const content = message?.userInputMessage?.content;
  return typeof content === "string" && content.trimStart().startsWith("<CONTEXT_SUMMARY>") &&
    content.includes("</CONTEXT_SUMMARY>");
}

function rememberSessionStart(key, entry) {
  if (sessionStartStore.size >= MAX_SESSION_STARTS) {
    sessionStartStore.delete(sessionStartStore.keys().next().value);
  }
  sessionStartStore.set(key, { ...entry, lastUsed: Date.now() });
}

/**
 * Preserve Kiro cacheability by freezing the first user message (`msg0`) for a
 * session, replaying that exact message as the first history user on later
 * turns, and injecting volatile current-time context only into the current turn.
 * A rewritten first turn becomes the new frozen start instead of being overwritten.
 */
export function applyKiroSessionReplay({
  tenant,
  conversationId,
  connectionId,
  modelId,
  systemPrompt = "",
  contentPrefix = "",
  currentContentPrefix = "",
  history = [],
  currentMessage,
} = {}) {
  // Omitted tenant preserves direct callers; an untrusted HTTP caller has an explicit null.
  const canCache = conversationId && (tenant === undefined || (typeof tenant === "string" && tenant.length > 0));
  const key = canCache ? JSON.stringify([tenant ?? null, connectionId || null, conversationId]) : null;
  const existing = key ? sessionStartStore.get(key) : null;
  const baseHistory = clone(history) || [];
  const baseCurrent = clone(currentMessage) || { userInputMessage: { content: "" } };

  const firstUserIndex = findFirstUserIndex(baseHistory);
  const replaceableSessionStart = canReplaceSessionStart(baseHistory, firstUserIndex);
  const currentOnlyCompaction = existing && baseHistory.length === 0 && isContextSummary(baseCurrent) &&
    fingerprintSessionStart(baseCurrent) !== existing.sessionStartFingerprint;

  if (existing && existing.modelId === modelId && existing.systemPrompt === systemPrompt &&
      !currentOnlyCompaction && (!replaceableSessionStart ||
        fingerprintSessionStart(baseHistory[firstUserIndex]) === existing.sessionStartFingerprint)) {
    existing.lastUsed = Date.now();
    const sessionStart = ensureUserMessageModelId(clone(existing.sessionStart), modelId);
    if (replaceableSessionStart) {
      baseHistory[firstUserIndex] = sessionStart;
    } else {
      baseHistory.unshift(sessionStart);
      if (baseHistory.length === 1) {
        baseHistory.push({ assistantResponseMessage: { content: "..." } });
      }
    }
    return {
      history: ensureHistoryModelIds(baseHistory, modelId),
      currentMessage: prefixUserMessage(baseCurrent, currentContentPrefix, modelId),
      replayed: true,
    };
  }

  let sessionStart;
  let sessionStartFingerprint;
  let nextCurrent = ensureUserMessageModelId(baseCurrent, modelId);
  if (replaceableSessionStart) {
    sessionStartFingerprint = fingerprintSessionStart(baseHistory[firstUserIndex]);
    sessionStart = prefixUserMessage(baseHistory[firstUserIndex], contentPrefix, modelId);
    baseHistory[firstUserIndex] = clone(sessionStart);
    nextCurrent = prefixUserMessage(baseCurrent, currentContentPrefix, modelId);
  } else if (firstUserIndex >= 0) {
    const syntheticStart = { userInputMessage: { content: "", modelId } };
    sessionStartFingerprint = fingerprintSessionStart(syntheticStart);
    sessionStart = prefixUserMessage(syntheticStart, contentPrefix, modelId);
    baseHistory.unshift(clone(sessionStart));
    nextCurrent = prefixUserMessage(baseCurrent, currentContentPrefix, modelId);
  } else {
    sessionStartFingerprint = fingerprintSessionStart(baseCurrent);
    sessionStart = prefixUserMessage(baseCurrent, contentPrefix, modelId);
    nextCurrent = clone(sessionStart);
  }

  if (key) {
    rememberSessionStart(key, {
      sessionStart: clone(sessionStart),
      sessionStartFingerprint,
      modelId,
      systemPrompt,
    });
  }

  return {
    history: ensureHistoryModelIds(baseHistory, modelId),
    currentMessage: nextCurrent,
    replayed: false,
  };
}

export function clearKiroSessionReplayStore() {
  sessionStartStore.clear();
}

const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of sessionStartStore) {
    if (now - entry.lastUsed > MEMORY_CONFIG.sessionTtlMs) sessionStartStore.delete(key);
  }
}, MEMORY_CONFIG.sessionCleanupIntervalMs);
if (cleanup.unref) cleanup.unref();
