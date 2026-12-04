import { beforeEach, expect, it, vi } from "vitest";
import { GeminiWebExecutor } from "../../open-sse/executors/gemini-web.js";
import { acquireGeminiBrowser, releaseGeminiBrowser } from "../../open-sse/executors/gemini-web/browserLease.js";
import { readReplyState, waitForGeminiReply } from "../../open-sse/executors/gemini-web/domCapture.js";

vi.mock("../../open-sse/executors/gemini-web/browserLease.js", () => ({
  acquireGeminiBrowser: vi.fn(), releaseGeminiBrowser: vi.fn(),
}));
vi.mock("../../open-sse/executors/gemini-web/domCapture.js", () => ({
  readReplyState: vi.fn(), waitForGeminiReply: vi.fn(),
}));

const model = "gemini-3.1-pro";
const reply = "Fixture reply.";
const request = (stream, extra = {}) => ({
  model, stream, credentials: { cookie: "__Secure-1PSID=fixture-only" },
  body: { messages: [{ role: "user", content: "Fixture question." }], ...extra },
});
let page, context, browser, released;

beforeEach(() => {
  vi.resetAllMocks();
  page = {
    on: vi.fn(), goto: vi.fn(), close: vi.fn().mockResolvedValue(),
    locator: () => ({ count: async () => 1 }),
    waitForSelector: async () => ({ click: vi.fn() }), waitForTimeout: vi.fn(),
    keyboard: { insertText: vi.fn(), press: vi.fn() },
  };
  context = { addCookies: vi.fn(), newPage: async () => page, close: vi.fn().mockResolvedValue() };
  browser = { newContext: async () => context };
  released = Promise.withResolvers();
  acquireGeminiBrowser.mockResolvedValue(browser);
  releaseGeminiBrowser.mockImplementation(async () => { released.resolve(); });
  readReplyState.mockResolvedValue({ count: 0, lastText: "" });
  waitForGeminiReply.mockImplementation(async ({ onDelta }) => { onDelta?.(reply); return reply; });
});

it.each([false, true])("returns a plain reply and releases its browser lease (stream=%s)", async (stream) => {
  const { response } = await new GeminiWebExecutor().execute(request(stream));
  expect(page.keyboard.insertText).toHaveBeenCalledWith("Fixture question.");
  expect(page.keyboard.press).toHaveBeenCalledWith("Enter");
  expect(readReplyState).toHaveBeenCalledWith(page);
  const body = await response.text();
  expect(response.status, body).toBe(200);
  if (stream) {
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const events = body.split("\n\n").filter(Boolean).map((chunk) => chunk.replace(/^data: /, ""));
    expect(events.pop()).toBe("[DONE]");
    const choices = events.map((event) => JSON.parse(event).choices[0]);
    expect(choices.map((choice) => choice.delta.content ?? "").join("")).toBe(reply);
    expect(choices.at(-1).finish_reason).toBe("stop");
  } else {
    expect(JSON.parse(body).choices[0]).toMatchObject({
      message: { role: "assistant", content: reply }, finish_reason: "stop",
    });
  }
  await released.promise;
  expect(context.close).toHaveBeenCalledTimes(1);
  expect(releaseGeminiBrowser).toHaveBeenCalledExactlyOnceWith(browser);
  if (stream) expect(page.close).toHaveBeenCalledTimes(1);
});

it.each(["tools", "functions"])("rejects %s before opening a browser context", async (field) => {
  const { response } = await new GeminiWebExecutor().execute(request(false, { [field]: [{ name: "fixture" }] }));
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("does not support");
  expect(acquireGeminiBrowser).not.toHaveBeenCalled();
});
