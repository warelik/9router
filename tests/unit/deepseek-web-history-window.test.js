import { expect, it } from "vitest";
import { deepSeekSessionCacheKey as key, messagesToPrompt } from "../../open-sse/executors/deepseek-web.js";

const user = (content) => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });
const system = (content) => ({ role: "system", content });
const summary = "<CONTEXT_SUMMARY>Current goal.</CONTEXT_SUMMARY>";

it("retains the first user turn at and over the default window boundary", () => {
  const head = [system("System first"), user(summary)];
  const tail = Array.from({ length: 20 }, (_, i) => (i % 2 ? user : assistant)(`tail-${i}`));
  const atLimit = messagesToPrompt([...head, ...tail.slice(0, 19)]);
  const overLimit = messagesToPrompt([...head, ...tail]);
  expect(atLimit).toContain("Assistant: tail-0");
  expect(overLimit.startsWith(`System first\n\nUser: ${summary}`)).toBe(true);
  expect(overLimit).not.toContain("Assistant: tail-0");
  expect(overLimit).toContain("User: tail-19");
  expect(atLimit.split(summary)).toHaveLength(2);
  expect(overLimit.split(summary)).toHaveLength(2);
});

it("keeps a plain first user task and the latest turn even with a one-message window", () => {
  const head = user("Initial task without a summary tag");
  expect(messagesToPrompt([head], 1)).toBe(head.content);
  expect(messagesToPrompt([head, assistant("ack"), user("continue")], 1))
    .toBe(`User: ${head.content}\n\nUser: continue`);
});

it("scopes the persistent session to account, model, system and current head", () => {
  const initial = [system("original system"), user("original task")];
  const original = key("fixture-a", "model-a", initial);
  expect(key("fixture-a", "model-a", [...initial, assistant("answer"), user("continue")])).toBe(original);
  expect(key("fixture-a", "model-a", [initial[0], user(summary)])).not.toBe(original);
  expect(key("fixture-a", "model-a", [system("new system"), initial[1]])).not.toBe(original);
  expect(key("fixture-a", "model-b", initial)).not.toBe(original);
  expect(key("fixture-b", "model-a", initial)).not.toBe(original);
  expect(original).toMatch(/^[a-f0-9]{64}$/);
});
