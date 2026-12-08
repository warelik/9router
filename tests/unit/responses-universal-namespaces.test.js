import { expect, it } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { RESPONSES_ITEM, RESPONSES_TOOL } from "../../open-sse/translator/schema/index.js";
import { flattenResponsesNamespaces, shouldPreserveNativeResponsesNamespaces } from "../../open-sse/translator/concerns/responsesNamespaces.js";
import { restoreToolNames } from "../../open-sse/utils/opencodeFingerprint.js";

const ns = { type: RESPONSES_TOOL.NAMESPACE, name: "multi_agent_v1", description: "Agent management.", tools: [
  { type: RESPONSES_TOOL.FUNCTION, name: "wait_agent", description: "Wait for updates.", parameters: { type: "object", properties: { targets: { type: "array" } } } },
  { type: RESPONSES_TOOL.CUSTOM, name: "wait_agent", format: { type: "text" } },
] };
const base = () => ({ model: "m", tools: [{ type: RESPONSES_TOOL.FUNCTION, name: "wait_agent" }, ns], input: [
  { type: RESPONSES_ITEM.MESSAGE, role: "user", content: [{ type: "input_text", text: "wait" }] },
  { type: RESPONSES_ITEM.FUNCTION_CALL, name: "wait_agent", namespace: "multi_agent_v1", call_id: "c1", arguments: '{"targets":["a"]}' },
  { type: RESPONSES_ITEM.FUNCTION_CALL_OUTPUT, namespace: "multi_agent_v1", call_id: "c1", output: "ok" },
], tool_choice: { type: RESPONSES_TOOL.ALLOWED_TOOLS, mode: "required", tools: [{ type: RESPONSES_TOOL.NAMESPACE, name: "multi_agent_v1" }] }});

it("preserves namespace declarations for native OpenAI Responses providers", () => {
  for (const provider of [null, "openai", "codex"]) expect(shouldPreserveNativeResponsesNamespaces(provider, FORMATS.OPENAI_RESPONSES, {})).toBe(true);
  expect(shouldPreserveNativeResponsesNamespaces("openai-compatible-openrouter", FORMATS.OPENAI_RESPONSES, { baseUrl: "https://api.openai.com/v1" })).toBe(true);
  expect(shouldPreserveNativeResponsesNamespaces("openai-compatible-other", FORMATS.OPENAI_RESPONSES, { baseUrl: "https://example.com/v1" })).toBe(false);
});

it("flattens namespaces without mutating the request and rewrites history and choices", () => {
  const body = base(); const before = structuredClone(body);
  const { body: out, toolNameMap } = flattenResponsesNamespaces(body);
  expect(body).toEqual(before);
  expect(out).not.toBe(body);
  expect(out.tools.every(tool => tool.type !== RESPONSES_TOOL.NAMESPACE)).toBe(true);
  expect(out.input[1]).not.toHaveProperty("namespace");
  expect(out.input[1].name).toBe("multi_agent_v1__wait_agent");
  expect(out.tools[1].description).toBe("Agent management.\n\nWait for updates.");
  expect(out.tools[2].name).toMatch(/^ns_/);
  expect(out.input[2]).not.toHaveProperty("namespace");
  expect(out.tool_choice.tools.length).toBe(2);
  expect([...toolNameMap.values()]).toEqual(expect.arrayContaining([
    { name: "wait_agent", namespace: "multi_agent_v1", type: RESPONSES_TOOL.FUNCTION },
    { name: "wait_agent", namespace: "multi_agent_v1", type: RESPONSES_TOOL.CUSTOM, format: { type: "text" } },
  ]));
  const alias = out.input[1].name;
  expect(restoreToolNames({ type: "response.function_call_arguments.done", name: alias, arguments: '{"targets":["a"]}' }, toolNameMap)).toMatchObject({ name: "wait_agent", namespace: "multi_agent_v1" });
});

it("rewrites declarations in additional_tools before namespaced history and preserves outputs without call_id", () => {
  const body = {
    input: [
      { type: RESPONSES_ITEM.FUNCTION_CALL, name: "late", namespace: "workers", call_id: "c2", arguments: "{}" },
      { type: RESPONSES_ITEM.FUNCTION_CALL_OUTPUT, name: "late", namespace: "workers", output: "ok" },
      { type: RESPONSES_ITEM.ADDITIONAL_TOOLS, tools: [
        { type: RESPONSES_TOOL.NAMESPACE, name: "workers", tools: [{ type: RESPONSES_TOOL.FUNCTION, name: "late" }] },
      ] },
    ],
    tool_choice: { type: RESPONSES_TOOL.NAMESPACE, name: "workers" },
  };
  const { body: out } = flattenResponsesNamespaces(body);
  expect(out.input[0].name).toBe("workers__late");
  expect(out.input[0]).not.toHaveProperty("namespace");
  expect(out.input[1]).toEqual(body.input[1]);
  expect(out.input[2].tools[0].name).toBe(out.input[0].name);
  expect(out.tool_choice).toEqual({ type: RESPONSES_TOOL.ALLOWED_TOOLS, mode: "required", tools: [{ type: RESPONSES_TOOL.FUNCTION, name: out.input[0].name }] });
});

it.each(["response.created", "response.in_progress", "response.completed"])("restores echoed declarations and choices in %s", type => {
  const { body: upstream, toolNameMap } = flattenResponsesNamespaces(base());
  toolNameMap.set("read_file_muse", "read_file");
  const response = {
    tools: [...upstream.tools, { type: "function", name: "read_file_muse" }, { type: "web_search" }],
    tool_choice: { ...upstream.tool_choice, tools: [...upstream.tool_choice.tools, { type: "function", name: "read_file_muse" }] },
  };
  const event = { type, response };
  const before = structuredClone(event);
  expect(restoreToolNames(event, toolNameMap)).toEqual({ type, response: {
    tools: [
      { type: "function", name: "wait_agent" },
      { type: "namespace", name: ns.name, tools: [
        { ...ns.tools[0], description: "Agent management.\n\nWait for updates." },
        { ...ns.tools[1], description: "Agent management." },
      ] },
      { type: "function", name: "read_file" },
      { type: "web_search" },
    ],
    tool_choice: { type: "allowed_tools", mode: "required", tools: [
      { type: "function", name: "wait_agent", namespace: ns.name },
      { type: "custom", name: "wait_agent", namespace: ns.name },
      { type: "function", name: "read_file" },
    ] },
  } });
  expect(event).toEqual(before);
});

it("restores only unambiguous dotted names and leaves streamed arguments untouched", () => {
  const { toolNameMap } = flattenResponsesNamespaces({ tools: [{ ...ns, tools: [ns.tools[0]] }] });
  const item = { type: "function_call", name: `${ns.name}.wait_agent`, call_id: "c1", id: "fc_1", arguments: '{"targets":["a"]}' };
  expect(restoreToolNames(item, toolNameMap)).toEqual({ ...item, name: "wait_agent", namespace: ns.name });
  const done = { type: "response.function_call_arguments.done", name: item.name, item_id: item.id, arguments: item.arguments };
  expect(restoreToolNames(done, toolNameMap)).toEqual({ ...done, name: "wait_agent", namespace: ns.name });
  expect(restoreToolNames(item, flattenResponsesNamespaces(base()).toolNameMap)).toBe(item);
});

it("returns the original object for a namespace-free request", () => {
  const body = { model: "m", tools: [{ type: RESPONSES_TOOL.FUNCTION, name: "read" }] };
  const result = flattenResponsesNamespaces(body);
  expect(result.body).toBe(body);
  expect(result.toolNameMap.size).toBe(0);
});
