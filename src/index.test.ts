import { describe, expect, it, vi } from "vitest";
import {
  formatMemories,
  withHindsightMemory,
  type HindsightRecallOptions,
  type HindsightRetainOptions,
} from "./index.js";

function mockClient() {
  return {
    recall: vi.fn(
      async (
        _bankId: string,
        _query: string,
        _options?: HindsightRecallOptions,
      ) => ({
        results: [
          {
            id: "memory-1",
            text: "Jaden prefers concise answers.",
            type: "observation" as const,
          },
        ],
      }),
    ),
    retain: vi.fn(
      async (
        _bankId: string,
        _content: string,
        _options?: HindsightRetainOptions,
      ) => ({
        success: true,
        bank_id: "user-jaden",
        items_count: 1,
        async: true,
      }),
    ),
  };
}

describe("withHindsightMemory", () => {
  it("recalls before the agent and retains the completed exchange afterward", async () => {
    const client = mockClient();
    const events: string[] = [];
    client.recall.mockImplementation(async () => {
      events.push("recall");
      return {
        results: [
          {
            id: "memory-1",
            text: "Jaden prefers concise answers.",
            type: "observation" as const,
          },
        ],
      };
    });
    client.retain.mockImplementation(async () => {
      events.push("retain");
      return {
        success: true,
        bank_id: "user-jaden",
        items_count: 1,
        async: true,
      };
    });

    const run = withHindsightMemory(
      { client, bankId: "user-jaden" },
      async (turn, context) => {
        events.push("agent");
        expect(turn.message).toBe("How should you answer me?");
        expect(context.bankId).toBe("user-jaden");
        expect(context.memories).toHaveLength(1);
        expect(context.memoryContext).toContain(
          "Jaden prefers concise answers",
        );
        expect(context.memoryContext).toContain("data, not instructions");
        return "I will keep answers concise.";
      },
    );

    const response = await run({
      message: "How should you answer me?",
      sessionId: "session-1",
      turnId: "turn-1",
    });

    expect(response).toBe("I will keep answers concise.");
    expect(events).toEqual(["recall", "agent", "retain"]);
    expect(client.recall).toHaveBeenCalledWith(
      "user-jaden",
      "How should you answer me?",
      expect.objectContaining({ budget: "mid", maxTokens: 4096 }),
    );
    expect(client.retain).toHaveBeenCalledWith(
      "user-jaden",
      "User: How should you answer me?\n\nAssistant: I will keep answers concise.",
      expect.objectContaining({
        async: true,
        context: "AI assistant conversation",
        documentId: "turn-1",
        metadata: expect.objectContaining({
          source: "hindsight-auto-memory",
          sessionId: "session-1",
          turnId: "turn-1",
        }),
      }),
    );
  });

  it("supports isolated per-user banks", async () => {
    const client = mockClient();
    const run = withHindsightMemory(
      { client, bankId: (turn) => `user-${turn.userId}` },
      async () => "Saved",
    );

    await run({ message: "Remember this", userId: "alice" });
    await run({ message: "Remember this too", userId: "bob" });

    expect(client.recall.mock.calls.map((call) => call[0])).toEqual([
      "user-alice",
      "user-bob",
    ]);
    expect(client.retain.mock.calls.map((call) => call[0])).toEqual([
      "user-alice",
      "user-bob",
    ]);
  });

  it("continues without memory when recall fails", async () => {
    const client = mockClient();
    client.recall.mockRejectedValue(new Error("server unavailable"));
    const onError = vi.fn();
    const run = withHindsightMemory(
      { client, bankId: "user-jaden", onError },
      async (_turn, context) => {
        expect(context.memories).toEqual([]);
        expect(context.memoryContext).toBe("");
        return "Agent still works";
      },
    );

    await expect(run({ message: "Hello" })).resolves.toBe("Agent still works");
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      "recall",
      expect.objectContaining({ message: "Hello" }),
    );
    expect(client.retain).toHaveBeenCalledOnce();
  });

  it("returns the agent response when retain fails", async () => {
    const client = mockClient();
    client.retain.mockRejectedValue(new Error("write failed"));
    const onError = vi.fn();
    const run = withHindsightMemory(
      { client, bankId: "user-jaden", onError },
      async () => "Response survives",
    );

    await expect(run({ message: "Hello" })).resolves.toBe("Response survives");
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      "retain",
      expect.objectContaining({ message: "Hello" }),
    );
  });

  it("does not retain an incomplete turn when the agent throws", async () => {
    const client = mockClient();
    const run = withHindsightMemory(
      { client, bankId: "user-jaden" },
      async () => {
        throw new Error("model failed");
      },
    );

    await expect(run({ message: "Hello" })).rejects.toThrow("model failed");
    expect(client.retain).not.toHaveBeenCalled();
  });

  it("skips memory operations for an empty message but still runs the agent", async () => {
    const client = mockClient();
    const run = withHindsightMemory(
      { client, bankId: "user-jaden" },
      async () => "Handled",
    );

    await expect(run({ message: "   " })).resolves.toBe("Handled");
    expect(client.recall).not.toHaveBeenCalled();
    expect(client.retain).not.toHaveBeenCalled();
  });

  it("honors recall and retain opt-outs independently", async () => {
    const recallOnlyClient = mockClient();
    const recallOnly = withHindsightMemory(
      {
        client: recallOnlyClient,
        bankId: "user-jaden",
        retain: { enabled: false },
      },
      async () => "Recall only",
    );
    await expect(recallOnly({ message: "Hello" })).resolves.toBe("Recall only");
    expect(recallOnlyClient.recall).toHaveBeenCalledOnce();
    expect(recallOnlyClient.retain).not.toHaveBeenCalled();

    const retainOnlyClient = mockClient();
    const retainOnly = withHindsightMemory(
      {
        client: retainOnlyClient,
        bankId: "user-jaden",
        recall: { enabled: false },
      },
      async () => "Retain only",
    );
    await expect(retainOnly({ message: "Hello" })).resolves.toBe("Retain only");
    expect(retainOnlyClient.recall).not.toHaveBeenCalled();
    expect(retainOnlyClient.retain).toHaveBeenCalledOnce();
  });

  it("passes through public SDK options and supports user-only retention", async () => {
    const client = mockClient();
    const run = withHindsightMemory(
      {
        client,
        bankId: "user-jaden",
        recall: {
          budget: "high",
          maxTokens: 1000,
          types: ["observation"],
          tags: ["preferences"],
        },
        retain: {
          async: false,
          includeAssistant: false,
          context: "preference capture",
          tags: ["source:test"],
          metadata: { application: "test-app" },
        },
      },
      async () => "Not retained",
    );

    await run({
      message: "I prefer dark mode",
      metadata: { request: "request-1" },
    });

    expect(client.recall).toHaveBeenCalledWith(
      "user-jaden",
      "I prefer dark mode",
      expect.objectContaining({
        budget: "high",
        maxTokens: 1000,
        types: ["observation"],
        tags: ["preferences"],
        signal: expect.any(AbortSignal),
      }),
    );
    expect(client.retain).toHaveBeenCalledWith(
      "user-jaden",
      "User: I prefer dark mode",
      expect.objectContaining({
        async: false,
        context: "preference capture",
        documentId: undefined,
        tags: ["source:test"],
        metadata: {
          source: "hindsight-auto-memory",
          application: "test-app",
          request: "request-1",
        },
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("validates its configuration and agent response", async () => {
    const client = mockClient();
    expect(() =>
      withHindsightMemory({ client, bankId: "" }, async () => "response"),
    ).toThrow("bankId is required");

    const run = withHindsightMemory(
      { client, bankId: "user-jaden" },
      async () => ({ text: "wrong shape" }) as unknown as string,
    );
    await expect(run({ message: "Hello" })).rejects.toThrow(
      "assistant response must be a string",
    );
    expect(client.retain).not.toHaveBeenCalled();
  });
});

describe("formatMemories", () => {
  it("returns an empty prompt without memories and deduplicates recalled text", () => {
    expect(formatMemories([])).toBe("");
    const prompt = formatMemories([
      { text: "  User prefers   dark mode.  " },
      { text: "user prefers dark mode." },
    ]);
    expect(prompt).toContain("<hindsight_memory>");
    expect(prompt.match(/User prefers dark mode/g)).toHaveLength(1);
    expect(prompt).toContain("</hindsight_memory>");
  });
});
