import {
  createHindsightClients,
  createHindsightMemory,
} from "../dist/index.js";

const bankId =
  process.env.HINDSIGHT_BANK_ID ?? "hindsight-auto-memory-full-example";
const { client, apiClient, sdk } = createHindsightClients({
  baseUrl: process.env.HINDSIGHT_API_URL ?? "http://localhost:8888",
  apiKey: process.env.HINDSIGHT_API_KEY,
  userAgent: "hindsight-auto-memory-full-example/0.2.0",
});

await client.createBank(bankId);
await client.updateBankConfig(bankId, {
  retainMission:
    "Extract durable preferences, decisions, commitments, technical outcomes, and corrections. Ignore greetings and transient filler.",
  observationsMission:
    "Consolidate durable patterns and preference changes with evidence. Ignore one-off chatter.",
  reflectMission:
    "I am a precise assistant who grounds recommendations in the user's actual history.",
  enableObservations: true,
  enableTextSearch: true,
  enableGraphRetrieval: true,
  enableTemporalRetrieval: true,
  enableReranking: true,
  recallPreferObservations: true,
});

const memory = createHindsightMemory({
  client,
  apiClient,
  sdk,
  bankId,
  autoTags: true,
  recall: {
    budget: "mid",
    maxTokens: 4096,
    cacheTtlMs: 30_000,
    staleIfError: true,
  },
  reflect: {
    enabled: false, // Enable for synthesized, cited answers instead of raw context.
    budget: "low",
    includeFacts: true,
  },
  mentalModels: {
    ids: ["user-profile"],
    detail: "content",
  },
  retain: {
    async: true,
    background: true,
    fullHistory: true,
    maxConcurrent: 2,
    maxQueue: 1_000,
  },
  onError: (error, phase) => console.warn(`Memory ${phase} failed:`, error),
  onMetric: (event) => {
    if (event.outcome === "error") console.warn("Memory metric:", event);
  },
});

const run = memory.wrap(async (turn, context) => {
  // Replace this with your model or agent call. memoryContext contains all
  // recalled facts, optional reflect output, mental models, and thoughts.
  return context.memoryContext || "No relevant memories were found.";
});

const message =
  process.argv.slice(2).join(" ") || "What do you remember about me?";
const response = await run({
  message,
  history: [],
  userId: "demo-user",
  sessionId: "demo-session",
  turnId: `demo-${crypto.randomUUID()}`,
  timestamp: new Date(),
});

console.log(response);
console.log("Metrics:", memory.getMetrics());
console.log("Capabilities:", await memory.getCapabilities());

await memory.flush();
await memory.close();
