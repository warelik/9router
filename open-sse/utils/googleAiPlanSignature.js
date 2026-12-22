import {
  GEMINI_IMPORTED_HISTORY as SKIP_THOUGHT_SIGNATURE,
  DEFAULT_THINKING_AG_SIGNATURE,
  DEFAULT_THINKING_GEMINI_CLI_SIGNATURE,
  DEFAULT_THINKING_VERTEX_SIGNATURE,
} from "../config/defaultThinkingSignature.js";

export { SKIP_THOUGHT_SIGNATURE };
const PLACEHOLDER_SIGNATURES = new Set([
  SKIP_THOUGHT_SIGNATURE,
  DEFAULT_THINKING_AG_SIGNATURE,
  DEFAULT_THINKING_GEMINI_CLI_SIGNATURE,
  DEFAULT_THINKING_VERTEX_SIGNATURE,
]);
const PACKED_PREFIX = "gaip1:";

function decodePackedSignature(signature) {
  if (typeof signature !== "string") return null;
  let decoded = signature;
  if (signature.startsWith("Z2FpcDE6")) {
    try { decoded = atob(signature); } catch { return null; }
  }
  const match = /^gaip1:([^\s:]*):([^\s,:]*)$/.exec(decoded);
  if (!match) return null;
  const thoughts = match[1] ? match[1].split(",") : [];
  if (thoughts.some(sig => !sig) || (!thoughts.length && !match[2])) return null;
  return { thoughts, own: match[2] || undefined };
}

export function isRealSignature(signature) {
  return typeof signature === "string" && signature.length > 0 && !PLACEHOLDER_SIGNATURES.has(signature)
    && !signature.startsWith(PACKED_PREFIX) && !decodePackedSignature(signature);
}

export function packSignature(thoughts, own) {
  thoughts = thoughts.filter(isRealSignature);
  own = isRealSignature(own) ? own : undefined;
  if (!thoughts.length && !own) return undefined;
  return btoa(`${PACKED_PREFIX}${thoughts.join(",")}:${own || ""}`);
}

export function unpackSignature(signature) {
  const packed = decodePackedSignature(signature);
  if (packed) return { thoughts: packed.thoughts.filter(isRealSignature), own: isRealSignature(packed.own) ? packed.own : undefined };
  return { thoughts: [], own: isRealSignature(signature) ? signature : undefined };
}

export function unwrapGoogleAiPlanSignaturesForNativeGemini(body) {
  if (!Array.isArray(body?.contents)) return body;
  let changed = false;
  const contents = body.contents.map(content => {
    if (content?.role !== "model" || !Array.isArray(content.parts)) return content;
    let expanded = false;
    const parts = content.parts.flatMap(part => {
      if (!part?.functionCall) return [part];
      const { thoughtSignature, thought_signature, ...rest } = part;
      const packed = decodePackedSignature(thoughtSignature || thought_signature);
      if (!packed) return [part];
      expanded = true;
      const thoughts = packed.thoughts.filter(isRealSignature);
      const own = isRealSignature(packed.own) ? packed.own : thoughts.pop();
      return [...thoughts.map(sig => ({ thoughtSignature: sig })), { ...rest, ...(own ? { thoughtSignature: own } : {}) }];
    });
    if (!expanded) return content;
    changed = true;
    return { ...content, parts };
  });
  return changed ? { ...body, contents } : body;
}
