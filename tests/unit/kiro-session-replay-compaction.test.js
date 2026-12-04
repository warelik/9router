import { beforeEach, describe, expect, it } from "vitest";
import { claudeToKiroRequest } from "../../open-sse/translator/request/claude-to-kiro.js";
import { applyKiroSessionReplay, clearKiroSessionReplayStore } from "../../open-sse/utils/kiroSessionReplay.js";
import { clearSessionStore } from "../../open-sse/utils/sessionManager.js";

const modelId = "claude-sonnet-5-5";
const systemPrompt = "Stable system instructions";
const original = "Task that preceded compaction";
const summary = "<CONTEXT_SUMMARY>Continue the new task.</CONTEXT_SUMMARY>";
const followUp = "Work on the current task";
const time = (turn) => `[Context: Current time is 2026-12-04T07:0${turn}:00.000Z]`;
const prefix = (turn) => `${systemPrompt}\n\n${time(turn)}`;
const user = (content) => ({ userInputMessage: { content, modelId } });
const assistant = { assistantResponseMessage: { content: "Understood" } };
const replay = (turn, currentMessage, history = []) => applyKiroSessionReplay({
  conversationId: "kiro-replay-compaction",
  connectionId: "kiro-account",
  modelId,
  systemPrompt,
  contentPrefix: prefix(turn),
  currentContentPrefix: time(turn),
  history,
  currentMessage,
});

beforeEach(() => {
  clearKiroSessionReplayStore();
  clearSessionStore();
});

describe("Kiro session replay after compaction", () => {
  it("replays the frozen first turn of append-only history", () => {
    const first = replay(1, user(original));
    const second = replay(2, user(followUp), [user(original), assistant]);

    expect(first.currentMessage).toEqual(user(`${prefix(1)}\n\n${original}`));
    expect(second.history).toEqual([first.currentMessage, assistant]);
    expect(second.currentMessage).toEqual(user(`${time(2)}\n\n${followUp}`));
    expect(second.replayed).toBe(true);
  });

  it("restores the frozen start for an ordinary stateless continuation", () => {
    const first = replay(1, user(original));
    const second = replay(2, user(followUp));

    expect(second.history).toEqual([
      first.currentMessage,
      { assistantResponseMessage: { content: "..." } },
    ]);
    expect(second.currentMessage).toEqual(user(`${time(2)}\n\n${followUp}`));
    expect(second.replayed).toBe(true);
  });

  it("freezes the rewritten history start in place of the old first turn", () => {
    replay(1, user(original));
    const history = [user(summary), assistant];
    const compacted = replay(2, user(followUp), history);

    expect(compacted.history).toEqual([user(`${prefix(2)}\n\n${summary}`), assistant]);
    expect(JSON.stringify(compacted)).not.toContain(original);
    expect(compacted.replayed).toBe(false);

    const third = replay(3, user("Next turn"), [...history, user(followUp), assistant]);
    expect(third.history[0]).toEqual(compacted.history[0]);
    expect(JSON.stringify(third)).not.toContain(original);
    expect(third.replayed).toBe(true);
  });

  it("freezes an explicit summary sent without history", () => {
    replay(1, user(original));
    const compacted = replay(2, user(summary));

    expect(compacted.history).toEqual([]);
    expect(compacted.currentMessage).toEqual(user(`${prefix(2)}\n\n${summary}`));
    expect(JSON.stringify(compacted)).not.toContain(original);
    expect(compacted.replayed).toBe(false);

    const third = replay(3, user(followUp), [user(summary), assistant]);
    expect(third.history[0]).toEqual(compacted.currentMessage);
    expect(third.replayed).toBe(true);
  });

  it("does not replace a first history turn carrying tool results", () => {
    const first = replay(1, user(original));
    const result = user("Tool output");
    result.userInputMessage.userInputMessageContext = {
      toolResults: [{ toolUseId: "call-1", status: "success", content: [{ text: "kept" }] }],
    };
    const second = replay(2, user(followUp), [result, assistant]);

    expect(second.history).toEqual([first.currentMessage, result, assistant]);
    expect(second.currentMessage).toEqual(user(`${time(2)}\n\n${followUp}`));
    expect(second.replayed).toBe(true);
  });

  it("preserves a compacted start in the Claude-to-Kiro target payload", () => {
    const credentials = {
      connectionId: "kiro-account",
      rawHeaders: { "x-session-id": "kiro-claude-replay-compaction" },
    };
    const translate = (messages) => claudeToKiroRequest(modelId, {
      system: systemPrompt,
      messages,
    }, true, credentials).conversationState;

    const first = translate([{ role: "user", content: original }]);
    const compacted = translate([
      { role: "user", content: [{ type: "text", text: summary }] },
      { role: "assistant", content: "Understood" },
      { role: "user", content: followUp },
    ]);

    expect(compacted.conversationId).toBe(first.conversationId);
    expect(compacted.history[0].userInputMessage.content).toContain(summary);
    expect(compacted.currentMessage.userInputMessage.content).toContain(followUp);
    expect(JSON.stringify(compacted)).not.toContain(original);
  });
});
