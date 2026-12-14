import { describe, it, expect, vi, afterEach } from "vitest";
import "../translator/registerAll.js";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { KiroExecutor } = await import("../../open-sse/executors/kiro.js");
import { crc32 } from "../../open-sse/utils/awsEventStream.js";
import { kiroToClaudeResponse } from "../../open-sse/translator/response/kiro-to-claude.js";
import { kiroToOpenAIResponse } from "../../open-sse/translator/response/kiro-to-openai.js";
import { claudeToKiroRequest } from "../../open-sse/translator/request/claude-to-kiro.js";
import { openaiToKiroRequest } from "../../open-sse/translator/request/openai-to-kiro.js";
import { canonicalizeKiroConversation } from "../../open-sse/translator/concerns/kiroConversation.js";

const enc = new TextEncoder();

function encodeHeader(name, value) {
  const nameBytes = enc.encode(name);
  const valBytes = enc.encode(value);
  const out = new Uint8Array(1 + nameBytes.length + 1 + 2 + valBytes.length);
  const view = new DataView(out.buffer);
  out[0] = nameBytes.length;
  out.set(nameBytes, 1);
  out[1 + nameBytes.length] = 7; // string
  view.setUint16(2 + nameBytes.length, valBytes.length, false);
  out.set(valBytes, 4 + nameBytes.length);
  return out;
}

function buildEventFrame(eventType, payloadObj) {
  const headersParts = [
    encodeHeader(":message-type", "event"),
    encodeHeader(":event-type", eventType),
    encodeHeader(":content-type", "application/json"),
  ];
  const headersLen = headersParts.reduce((s, p) => s + p.length, 0);
  const headers = new Uint8Array(headersLen);
  let off = 0;
  for (const part of headersParts) {
    headers.set(part, off);
    off += part.length;
  }
  const payload = enc.encode(JSON.stringify(payloadObj));
  const totalLen = 12 + headersLen + payload.length + 4;
  const frame = new Uint8Array(totalLen);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLen, false);
  view.setUint32(4, headersLen, false);
  view.setUint32(8, crc32(frame.subarray(0, 8)), false);
  frame.set(headers, 12);
  frame.set(payload, 12 + headersLen);
  view.setUint32(totalLen - 4, crc32(frame.subarray(0, totalLen - 4)), false);
  return frame;
}

function concatBytes(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function parseSSEData(sseText) {
  const events = [];
  for (const line of sseText.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const raw = line.slice(6).trim();
    if (!raw || raw === "[DONE]") continue;
    events.push(JSON.parse(raw));
  }
  return events;
}

describe("Kiro signed reasoning replay & metadata usage", () => {
  afterEach(() => {
    fetchMock.mockReset();
  });

  it("extracts reasoning_signature, redacted_thinking, and metadataEvent.tokenUsage from EventStream", async () => {
    const exec = new KiroExecutor();
    const binary = concatBytes([
      buildEventFrame("reasoningContentEvent", { text: "Check step 1." }),
      buildEventFrame("reasoningContentEvent", { signature: "SIG_V1_OPAQUE" }),
      buildEventFrame("reasoningContentEvent", { redactedContent: "UkVEQUNURUQ=" }),
      buildEventFrame("assistantResponseEvent", { content: "Done." }),
      buildEventFrame("metadataEvent", {
        stopReason: "END_TURN",
        tokenUsage: {
          uncachedInputTokens: 120,
          cacheReadInputTokens: 4800,
          cacheWriteInputTokens: 200,
          outputTokens: 45,
          totalTokens: 5165,
        },
      }),
    ]);

    const rawResponse = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(binary);
          controller.close();
        },
      }),
      { status: 200 }
    );

    const sseResp = exec.transformEventStreamToSSE(rawResponse, "claude-opus-5.5");
    const chunks = parseSSEData(await sseResp.text());

    expect(chunks.map((c) => c.choices?.[0]?.delta)).toEqual([
      { role: "assistant", reasoning_content: "Check step 1." },
      { reasoning_signature: "SIG_V1_OPAQUE" },
      { redacted_thinking: "UkVEQUNURUQ=" },
      { content: "Done." },
      {},
    ]);
    const finalChunk = chunks[chunks.length - 1];
    expect(finalChunk.choices[0].finish_reason).toBe("stop");
    expect(finalChunk.usage).toEqual({
      prompt_tokens: 5120,
      completion_tokens: 45,
      total_tokens: 5165,
      cache_read_input_tokens: 4800,
      cache_creation_input_tokens: 200,
    });
  });

  it("translates signature and redacted_thinking to Claude SSE while stripping them for OpenAI", () => {
    const claudeState = {};
    const c1 = kiroToClaudeResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      model: "claude-opus-5.5",
      choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "plan" }, finish_reason: null }],
    }, claudeState);
    const c2 = kiroToClaudeResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      model: "claude-opus-5.5",
      choices: [{ index: 0, delta: { reasoning_signature: "SIG_ABC" }, finish_reason: null }],
    }, claudeState);
    const c3 = kiroToClaudeResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      model: "claude-opus-5.5",
      choices: [{ index: 0, delta: { redacted_thinking: "BLOB_1" }, finish_reason: null }],
    }, claudeState);
    const c4 = kiroToClaudeResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      model: "claude-opus-5.5",
      choices: [{ index: 0, delta: { content: "Answer" }, finish_reason: null }],
    }, claudeState);
    const c5 = kiroToClaudeResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      model: "claude-opus-5.5",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    }, claudeState);

    const allClaude = [...(c1 || []), ...(c2 || []), ...(c3 || []), ...(c4 || []), ...(c5 || [])];
    expect(allClaude).toContainEqual({
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    });
    expect(allClaude).toContainEqual({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "plan" },
    });
    expect(allClaude).toContainEqual({
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "SIG_ABC" },
    });
    expect(allClaude).toContainEqual({ type: "content_block_stop", index: 0 });
    expect(allClaude).toContainEqual({
      type: "content_block_start",
      index: 1,
      content_block: { type: "redacted_thinking", data: "BLOB_1" },
    });
    expect(allClaude).toContainEqual({ type: "content_block_stop", index: 1 });

    // OpenAI translator drops internal reasoning_signature / redacted_thinking keys and returns null for empty delta chunks.
    expect(kiroToOpenAIResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { reasoning_signature: "SIG_ABC" }, finish_reason: null }],
    }, {})).toBeNull();
    expect(kiroToOpenAIResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { redacted_thinking: "BLOB_1" }, finish_reason: null }],
    }, {})).toBeNull();
    const cleaned = kiroToOpenAIResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { reasoning_content: "plan", reasoning_signature: "SIG_ABC" }, finish_reason: null }],
    }, {});
    expect(cleaned.choices[0].delta).toEqual({ reasoning_content: "plan" });
  });

  it("maps signed thinking and redacted_thinking to assistantResponseMessage.reasoningContent and omits unsigned blocks", () => {
    const payload = claudeToKiroRequest("claude-opus-5.5", {
      tools: [{ name: "read_file", description: "Read file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
      messages: [
        { role: "user", content: "Inspect a.txt" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Step 1 thought", signature: "SIG_TURN_1" },
            { type: "text", text: "Checking a.txt" },
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "v=1" }],
        },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Unsigned reasoning should drop" },
            { type: "text", text: "Done checking." },
          ],
        },
        {
          role: "user",
          content: "Now inspect b.txt",
        },
        {
          role: "assistant",
          content: [
            { type: "redacted_thinking", data: "UkVEQUNURUQ=" },
            { type: "text", text: "Final check." },
          ],
        },
        { role: "user", content: "Summary?" },
      ],
    }, true, { rawHeaders: { "x-session-id": "kiro-reasoning-replay-unit" }, connectionId: "kiro-1" });

    const history = payload.conversationState.history;
    expect(history[1].assistantResponseMessage.reasoningContent).toEqual({
      reasoningText: { text: "Step 1 thought", signature: "SIG_TURN_1" },
    });
    expect(history[1].assistantResponseMessage.toolUses).toHaveLength(1);
    expect(history[3].assistantResponseMessage.reasoningContent).toBeUndefined();
    expect(history[5].assistantResponseMessage.reasoningContent).toEqual({
      redactedContent: "UkVEQUNURUQ=",
    });

    // Consecutive assistant turns preserve reasoningContent through mergeAssistant.
    const merged = canonicalizeKiroConversation({
      modelId: "claude-opus-5.5",
      history: [
        { userInputMessage: { content: "hi", modelId: "claude-opus-5.5" } },
        { assistantResponseMessage: { content: "first", reasoningContent: { reasoningText: { text: "t", signature: "s" } } } },
        { assistantResponseMessage: { content: "second" } },
      ],
      currentMessage: { userInputMessage: { content: "next", modelId: "claude-opus-5.5" } },
    });
    expect(merged.history[1].assistantResponseMessage.reasoningContent).toEqual({
      reasoningText: { text: "t", signature: "s" },
    });
  });

  it("retries once without history reasoningContent on 400 THINKING_SIGNATURE_INVALID and does not loop", async () => {
    const exec = new KiroExecutor();
    const okFrame = buildEventFrame("assistantResponseEvent", { content: "Recovered cleanly." });
    const badErr = JSON.stringify({
      message: "messages.1.content.0: Invalid `signature` in `thinking` block",
      reason: "THINKING_SIGNATURE_INVALID",
    });

    const bodiesSeen = [];
    fetchMock.mockImplementation(async (_url, init) => {
      bodiesSeen.push(JSON.parse(init.body));
      if (bodiesSeen.length === 1) {
        return new Response(badErr, { status: 400, headers: { "content-type": "application/json" } });
      }
      return new Response(okFrame, { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } });
    });

    const requestBody = {
      conversationState: {
        conversationId: "conv-retry-1",
        chatTriggerType: "MANUAL",
        history: [
          { userInputMessage: { content: "hi", modelId: "claude-opus-5.5" } },
          {
            assistantResponseMessage: {
              content: "part 1",
              reasoningContent: { reasoningText: { text: "foreign", signature: "BAD_SIG" } },
            },
          },
        ],
        currentMessage: { userInputMessage: { content: "next", modelId: "claude-opus-5.5" } },
      },
    };

    const res = await exec.execute({
      model: "claude-opus-5.5",
      body: requestBody,
      stream: true,
      credentials: { accessToken: "tok", providerSpecificData: { authMethod: "api_key" } },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodiesSeen[0].conversationState.history[1].assistantResponseMessage.reasoningContent).toBeDefined();
    expect(bodiesSeen[1].conversationState.history[1].assistantResponseMessage.reasoningContent).toBeUndefined();
    expect(res.response.status).toBe(200);
    expect(await res.response.text()).toContain("Recovered cleanly.");

    // Does not retry when history has no reasoningContent.
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      new Response(badErr, { status: 400, headers: { "content-type": "application/json" } })
    );
    const resNoReason = await exec.execute({
      model: "claude-opus-5.5",
      body: {
        conversationState: {
          conversationId: "conv-retry-2",
          chatTriggerType: "MANUAL",
          history: [
            { userInputMessage: { content: "hi", modelId: "claude-opus-5.5" } },
            { assistantResponseMessage: { content: "part 1" } },
          ],
          currentMessage: { userInputMessage: { content: "next", modelId: "claude-opus-5.5" } },
        },
      },
      stream: true,
      credentials: { accessToken: "tok", providerSpecificData: { authMethod: "api_key" } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resNoReason.response.status).toBe(400);

    // Does not loop if the retry without reasoningContent also fails with 400.
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      new Response(badErr, { status: 400, headers: { "content-type": "application/json" } })
    );
    const resLoop = await exec.execute({
      model: "claude-opus-5.5",
      body: requestBody,
      stream: true,
      credentials: { accessToken: "tok", providerSpecificData: { authMethod: "api_key" } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(resLoop.response.status).toBe(400);
  });

  it("keeps Turn 2+ user messages byte-identical across currentMessage -> history for prompt caching", () => {
    const claudeCreds = {
      connectionId: "kiro-cache-conn",
      rawHeaders: { "x-session-id": "kiro-cache-prefix-claude" },
    };
    const c1 = claudeToKiroRequest("claude-sonnet-5.5", {
      system: "Stable system instructions",
      messages: [{ role: "user", content: "Turn 1 prompt" }],
    }, true, claudeCreds);
    const c2 = claudeToKiroRequest("claude-sonnet-5.5", {
      system: "Stable system instructions",
      messages: [
        { role: "user", content: "Turn 1 prompt" },
        { role: "assistant", content: "Reply 1" },
        { role: "user", content: "Large Turn 2 payload" },
      ],
    }, true, claudeCreds);
    const c3 = claudeToKiroRequest("claude-sonnet-5.5", {
      system: "Stable system instructions",
      messages: [
        { role: "user", content: "Turn 1 prompt" },
        { role: "assistant", content: "Reply 1" },
        { role: "user", content: "Large Turn 2 payload" },
        { role: "assistant", content: "Reply 2" },
        { role: "user", content: "Turn 3 prompt" },
      ],
    }, true, claudeCreds);

    expect(c2.conversationState.history[0].userInputMessage.content).toBe(
      c1.conversationState.currentMessage.userInputMessage.content
    );
    expect(c2.conversationState.currentMessage.userInputMessage.content).toBe("Large Turn 2 payload");
    expect(c3.conversationState.history[0].userInputMessage.content).toBe(
      c1.conversationState.currentMessage.userInputMessage.content
    );
    expect(c3.conversationState.history[2].userInputMessage.content).toBe(
      c2.conversationState.currentMessage.userInputMessage.content
    );

    const openaiCreds = {
      connectionId: "kiro-cache-conn",
      rawHeaders: { "x-session-id": "kiro-cache-prefix-openai" },
    };
    const o1 = openaiToKiroRequest("claude-sonnet-5.5", {
      messages: [
        { role: "system", content: "Stable system" },
        { role: "user", content: "Turn 1 prompt" },
      ],
    }, true, openaiCreds);
    const o2 = openaiToKiroRequest("claude-sonnet-5.5", {
      messages: [
        { role: "system", content: "Stable system" },
        { role: "user", content: "Turn 1 prompt" },
        { role: "assistant", content: "Reply 1" },
        { role: "user", content: "Large Turn 2 payload" },
      ],
    }, true, openaiCreds);
    const o3 = openaiToKiroRequest("claude-sonnet-5.5", {
      messages: [
        { role: "system", content: "Stable system" },
        { role: "user", content: "Turn 1 prompt" },
        { role: "assistant", content: "Reply 1" },
        { role: "user", content: "Large Turn 2 payload" },
        { role: "assistant", content: "Reply 2" },
        { role: "user", content: "Turn 3 prompt" },
      ],
    }, true, openaiCreds);

    expect(o2.conversationState.currentMessage.userInputMessage.content).toBe("Large Turn 2 payload");
    expect(o3.conversationState.history[0].userInputMessage.content).toBe(
      o1.conversationState.currentMessage.userInputMessage.content
    );
    expect(o3.conversationState.history[2].userInputMessage.content).toBe(
      o2.conversationState.currentMessage.userInputMessage.content
    );
  });
});
