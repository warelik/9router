import { createHash } from "node:crypto";
import { FORMATS } from "../formats.js";
import { RESPONSES_ITEM, RESPONSES_TOOL } from "../schema/index.js";
import { RESPONSES_NAMESPACE_ALIAS, PORTABLE_COLLABORATION } from "../../config/runtimeConfig.js";
import { OPENAI_COMPAT_BASE } from "../../providers/shared.js";

export function shouldPreserveNativeResponsesNamespaces(provider, targetFormat, credentials) {
  if (targetFormat !== FORMATS.OPENAI_RESPONSES) return false;
  if (!provider || provider === "codex" || provider === "openai") return true;
  if (!provider.startsWith("openai-compatible-")) return false;
  const raw = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || credentials?.baseUrl || OPENAI_COMPAT_BASE;
  try { return new URL(raw || "").hostname === "api.openai.com"; } catch { return false; }
}

const childType = tool => tool?.type === RESPONSES_TOOL.CUSTOM || tool?.type === RESPONSES_TOOL.FUNCTION ? tool.type : null;
const callType = item => (item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT)
  ? RESPONSES_TOOL.CUSTOM
  : RESPONSES_TOOL.FUNCTION;

export function flattenResponsesNamespaces(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { body, toolNameMap: new Map() };
  const input = Array.isArray(body.input) ? body.input : [];
  const additional = input.filter(item => item?.type === RESPONSES_ITEM.ADDITIONAL_TOOLS);
  const lists = [body.tools, ...additional.map(item => item.tools)];
  const hasNamespace = lists.some(list => Array.isArray(list) && list.some(tool => tool?.type === RESPONSES_TOOL.NAMESPACE))
    || input.some(item => typeof item?.namespace === "string" && item.namespace)
    || Boolean(body.tool_choice?.namespace || body.tool_choice?.type === RESPONSES_TOOL.NAMESPACE)
    || (body.tool_choice?.type === RESPONSES_TOOL.ALLOWED_TOOLS && body.tool_choice.tools?.some(tool => tool?.namespace || tool?.type === RESPONSES_TOOL.NAMESPACE));
  if (!hasNamespace) return { body, toolNameMap: new Map() };

  const reserved = new Set();
  const map = new Map();
  const aliases = new Map();
  const namespaceChildren = new Map();
  for (const list of lists) for (const tool of Array.isArray(list) ? list : []) {
    if (tool?.type !== RESPONSES_TOOL.NAMESPACE && typeof tool?.name === "string") reserved.add(tool.name);
  }
  for (const item of input) if (!item?.namespace && typeof item?.name === "string") reserved.add(item.name);

  const aliasFor = (namespace, name, type, format, declared = false) => {
    const identity = JSON.stringify([namespace, name, type]);
    if (aliases.has(identity)) {
      const alias = aliases.get(identity);
      if (format !== undefined) map.set(alias, { ...map.get(alias), format });
      if (declared) {
        const descriptor = map.get(alias);
        const key = `${namespace}\0${type}`;
        if (!namespaceChildren.has(key)) namespaceChildren.set(key, []);
        if (!namespaceChildren.get(key).some(value => value.alias === alias)) {
          namespaceChildren.get(key).push({ type, name, alias });
        }
        if (descriptor && descriptor.format === undefined && format !== undefined) {
          map.set(alias, { ...descriptor, format });
        }
      }
      return alias;
    }
    const cleanNs = String(namespace).replace(/[^A-Za-z0-9_-]/g, "_");
    const cleanName = String(name).replace(/[^A-Za-z0-9_-]/g, "_");
    const readable = `${cleanNs}__${cleanName}`;
    let alias;
    if (cleanNs && cleanName && readable.length <= RESPONSES_NAMESPACE_ALIAS.maxLength && !reserved.has(readable)) {
      alias = readable;
    } else {
      const stem = `${RESPONSES_NAMESPACE_ALIAS.prefix}${namespace}_${name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, RESPONSES_NAMESPACE_ALIAS.stemLength);
      const hash = createHash("sha256").update(identity).digest("hex").slice(0, RESPONSES_NAMESPACE_ALIAS.hashLength);
      const base = `${stem}_${hash}`;
      alias = base;
      for (let n = 1; reserved.has(alias); n++) alias = `${base.slice(0, 58)}_${n}`;
    }
    reserved.add(alias); aliases.set(identity, alias);
    map.set(alias, { name, namespace, type, ...(type === RESPONSES_TOOL.CUSTOM && format !== undefined ? { format } : {}) });
    if (declared) {
      const key = `${namespace}\0${type}`;
      if (!namespaceChildren.has(key)) namespaceChildren.set(key, []);
      namespaceChildren.get(key).push({ type, name, alias });
    }
    return alias;
  };
  const rewriteChild = (namespace, parent, child) => {
    const type = childType(child); if (!type || typeof child.name !== "string" || !child.name.trim()) return null;
    const name = child.name.trim();
    let out = { ...child, name: aliasFor(namespace, name, type, child.format, true) };
    delete out.namespace;
    const message = out.parameters?.properties?.message;
    if (PORTABLE_COLLABORATION.messageTools.includes(name) && message && typeof message === "object" && message.encrypted !== undefined) {
      out.parameters = { ...out.parameters, properties: { ...out.parameters.properties, message: (({ encrypted, ...rest }) => rest)(message) } };
    }
    const description = [parent?.description, child.description].filter(value => typeof value === "string" && value).join("\n\n");
    if (description) out.description = description;
    return out;
  };
  const rewriteTools = list => Array.isArray(list) ? list.flatMap(tool => {
    if (tool?.type !== RESPONSES_TOOL.NAMESPACE || typeof tool.name !== "string" || !Array.isArray(tool.tools)) return [tool];
    return tool.tools.map(child => rewriteChild(tool.name.trim(), tool, child)).filter(Boolean);
  }) : list;

  // Register every declaration before rewriting history or tool_choice. Codex may
  // place additional_tools after function_call items in the same input array.
  if (Array.isArray(body.tools)) rewriteTools(body.tools);
  for (const item of additional) rewriteTools(item.tools);

  const rewritten = { ...body };
  if (Array.isArray(body.tools)) rewritten.tools = rewriteTools(body.tools);
  if (Array.isArray(body.input)) rewritten.input = input.map(item => {
    if (item?.type === RESPONSES_ITEM.ADDITIONAL_TOOLS) return { ...item, tools: rewriteTools(item.tools) };
    if ((item?.type === RESPONSES_ITEM.FUNCTION_CALL || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL) && item.namespace && item.name) {
      const { namespace, ...rest } = item; rest.name = aliasFor(namespace, item.name, callType(item)); return rest;
    }
    if ((item?.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) && item.namespace && typeof item.call_id === "string" && item.call_id.length > 0) {
      const { namespace, ...rest } = item;
      if (item.name) rest.name = aliasFor(namespace, item.name, callType(item));
      return rest;
    }
    return item;
  });
  const rewriteChoice = choice => {
    if (!choice || typeof choice !== "object" || Array.isArray(choice)) return choice;
    if (choice.type === RESPONSES_TOOL.NAMESPACE && choice.name) {
      const tools = [...namespaceChildren].filter(([key]) => key.startsWith(`${choice.name}\0`)).flatMap(([, values]) => values);
      return { type: RESPONSES_TOOL.ALLOWED_TOOLS, mode: "required", tools: tools.map(tool => ({ type: tool.type, name: tool.alias })) };
    }
    if ((choice.type === RESPONSES_TOOL.FUNCTION || choice.type === RESPONSES_TOOL.CUSTOM) && choice.namespace && choice.name) {
      const { namespace, ...rest } = choice; rest.name = aliasFor(namespace, choice.name, choice.type, choice.format); return rest;
    }
    if (choice.type === RESPONSES_TOOL.ALLOWED_TOOLS && Array.isArray(choice.tools)) return { ...choice, tools: choice.tools.flatMap(tool => {
      if (tool?.type === RESPONSES_TOOL.NAMESPACE && tool.name) return [...namespaceChildren].filter(([key]) => key.startsWith(`${tool.name}\0`)).flatMap(([, values]) => values.map(value => ({ type: value.type, name: value.alias })));
      const rewrittenTool = rewriteChoice(tool); return rewrittenTool ? [rewrittenTool] : [];
    }) };
    return choice;
  };
  if (body.tool_choice) rewritten.tool_choice = rewriteChoice(body.tool_choice);
  return { body: rewritten, toolNameMap: map };
}
