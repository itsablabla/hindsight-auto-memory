import { HindsightClient } from "@vectorize-io/hindsight-client";
import { withHindsightMemory } from "../dist/index.js";

const message = process.argv.slice(2).join(" ");
if (!message) {
  console.error('Usage: npm run example -- "What do you remember about me?"');
  process.exit(1);
}

const client = new HindsightClient({
  baseUrl: process.env.HINDSIGHT_API_URL ?? "http://localhost:8888",
  apiKey: process.env.HINDSIGHT_API_KEY,
  userAgent: "hindsight-auto-memory-example/0.2.0",
});

const run = withHindsightMemory(
  {
    client,
    bankId: process.env.HINDSIGHT_BANK_ID ?? (({ userId }) => `user-${userId}`),
    onError: (error, phase) => {
      console.warn(`Memory ${phase} failed; continuing without it:`, error);
    },
  },
  async (_turn, { memoryContext }) => {
    // Replace this demonstration with your existing model/agent call. Supply
    // memoryContext as system context and the turn message as the user prompt.
    return memoryContext || "No relevant memories were found.";
  },
);

const response = await run({
  message,
  userId: "demo-user",
  sessionId: "demo-session",
  turnId: `demo-${crypto.randomUUID()}`,
});

console.log(response);
