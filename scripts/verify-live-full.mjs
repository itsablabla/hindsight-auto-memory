import { randomUUID } from "node:crypto";
import {
  createHindsightClients,
  createHindsightMemory,
} from "../dist/index.js";

const baseUrl = process.env.HINDSIGHT_API_URL ?? "http://localhost:8888";
const suffix = randomUUID();
const bankId = `ham-full-${suffix}`;
const knowledgeBankId = `ham-kb-${suffix}`;
const sessionId = `session-${suffix}`;
const userId = "local-verification-user";
const verificationCode = `local-${suffix}`;
const results = [];
const memoryErrors = [];
const startedAt = Date.now();
const { client, apiClient, sdk } = createHindsightClients({
  baseUrl,
  apiKey: process.env.HINDSIGHT_API_KEY,
  userAgent: "hindsight-auto-memory-full-live/0.2.0",
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function phase(name, run) {
  const started = performance.now();
  const value = await run();
  const result = {
    name,
    passed: true,
    durationMs: Math.round(performance.now() - started),
  };
  results.push(result);
  console.log(`PASS ${name} (${result.durationMs} ms)`);
  return value;
}

let memory;
try {
  await phase("capabilities", async () => {
    const capabilities = await client.getVersion();
    assert(
      capabilities.api_version === "1.4.1",
      `Unexpected local version ${capabilities.api_version}`,
    );
    assert(capabilities.features.sessions, "Sessions are not enabled");
    assert(
      capabilities.features.knowledge_banks,
      "Knowledge banks are not enabled",
    );
  });

  await phase("bank configuration", async () => {
    await client.createBank(bankId);
    await client.updateBankConfig(bankId, {
      retainMission:
        "Extract the user's verification code and durable preferences exactly. Ignore filler.",
      observationsMission:
        "Consolidate the user's verification code and durable preferences with exact evidence.",
      reflectMission:
        "I answer with exact facts from the user's memory and never invent details.",
      enableObservations: true,
      enableAutoConsolidation: true,
      recallPreferObservations: true,
    });
    const { overrides } = await client.getBankConfig(bankId);
    assert(overrides.retain_mission, "Retain mission was not saved");
  });

  memory = createHindsightMemory({
    client,
    apiClient,
    sdk,
    bankId,
    autoTags: true,
    recall: { budget: "mid", maxTokens: 2048, cacheTtlMs: 60_000 },
    retain: { async: false, fullHistory: true, timeoutMs: 180_000 },
    onError: (error, phase) => memoryErrors.push({ error, phase }),
  });
  const run = memory.wrap(async (_turn, context) => context.memoryContext);

  await phase("full-history retain and strict-tag recall", async () => {
    await run({
      message: `Remember that my local verification code is ${verificationCode}.`,
      history: [],
      userId,
      sessionId,
      turnId: `save-${suffix}`,
      timestamp: new Date(),
    });
    const recalled = await run({
      message: "What is my local verification code?",
      history: [],
      userId,
      sessionId,
      turnId: `recall-${suffix}`,
    });
    assert(
      memoryErrors.length === 0,
      `Memory operation failed: ${memoryErrors[0]?.error ?? "unknown"}`,
    );
    assert(
      recalled.includes(verificationCode),
      "Strict-tag recall did not return the exact code",
    );
  });

  await phase("cache hit after retained write invalidation", async () => {
    const readOnly = createHindsightMemory({
      client,
      bankId,
      autoTags: true,
      recall: { cacheTtlMs: 60_000 },
      retain: { enabled: false },
      onError: (error, phase) => memoryErrors.push({ error, phase }),
    });
    const cachedRun = readOnly.wrap(async (_turn, context) =>
      JSON.stringify(context.fromCache),
    );
    const first = JSON.parse(
      await cachedRun({
        message: "What is my local verification code?",
        userId,
      }),
    );
    const second = JSON.parse(
      await cachedRun({
        message: "What is my local verification code?",
        userId,
      }),
    );
    assert(first === false, "First read unexpectedly came from cache");
    assert(second === true, "Second identical read was not served from cache");
    await readOnly.close();
  });

  await phase("observation consolidation", async () => {
    const response = await sdk.triggerConsolidation({
      client: apiClient,
      path: { bank_id: bankId },
      body: {},
      throwOnError: true,
    });
    await memory.waitForOperation(bankId, response.data.operation_id, {
      timeoutMs: 180_000,
    });
  });

  await phase("reflect with strict scope and evidence", async () => {
    const response = await client.reflect(
      bankId,
      "What is the user's local verification code? Answer with the exact code.",
      {
        tags: [`user:${userId}`],
        tagsMatch: "any_strict",
        budget: "low",
        includeFacts: true,
        signal: AbortSignal.timeout(180_000),
      },
    );
    assert(
      response.text.includes(verificationCode),
      "Reflect did not return the exact code",
    );
  });

  await phase("mental model create, wait, and read", async () => {
    const created = await client.createMentalModel(
      bankId,
      "Local Verification Profile",
      "What is the user's local verification code? Keep the exact code.",
      {
        id: `profile-${suffix}`,
        tags: [`user:${userId}`],
        trigger: {
          refreshAfterConsolidation: true,
          minRefreshIntervalSeconds: 60,
        },
      },
    );
    await memory.waitForOperation(bankId, created.operation_id, {
      timeoutMs: 180_000,
    });
    const model = await client.getMentalModel(bankId, `profile-${suffix}`, {
      detail: "content",
    });
    assert(
      model.content?.includes(verificationCode),
      "Mental model omitted the exact code",
    );
  });

  await phase("page create, wait, and read", async () => {
    const created = await client.createPage(
      bankId,
      "Local Verification Page",
      "What is the user's local verification code? Keep the exact code.",
      { tags: [`user:${userId}`] },
    );
    if (created.operation_id) {
      await memory.waitForOperation(bankId, created.operation_id, {
        timeoutMs: 180_000,
      });
    }
    const page = await client.getPage(bankId, created.page_id);
    assert(
      page.body?.includes(verificationCode),
      "Page omitted the exact code",
    );
  });

  await phase("live session append and turn readback", async () => {
    const sessionMemory = createHindsightMemory({
      client,
      apiClient,
      sdk,
      bankId,
      autoTags: true,
      sessions: { enabled: true, document: true, thoughts: false },
      onError: (error, phase) => memoryErrors.push({ error, phase }),
    });
    const sessionRun = sessionMemory.wrap(async () => "Session accepted");
    await sessionRun({
      message: `Session verification ${verificationCode}`,
      userId,
      sessionId,
      turnId: `session-turn-${suffix}`,
      timestamp: new Date(),
    });
    await sessionMemory.close();
    const detail = await sdk.getSession({
      client: apiClient,
      path: { bank_id: bankId, session_id: sessionId },
      throwOnError: true,
    });
    assert(
      detail.data.message_count === 2,
      "Session did not store both user and assistant messages",
    );
    const turns = await sdk.listSessionTurns({
      client: apiClient,
      path: { bank_id: bankId, session_id: sessionId },
      query: { limit: 10 },
      throwOnError: true,
    });
    assert(
      JSON.stringify(turns.data).includes(verificationCode),
      "Session turns omitted the verification text",
    );
  });

  await phase("knowledge bank ingest and search", async () => {
    await client.createKnowledgeBank(knowledgeBankId);
    await client.ingestKnowledgeTexts(knowledgeBankId, [
      {
        document_id: `doc-${suffix}`,
        text: `The authoritative local verification code is ${verificationCode}.`,
        filename: "verification.md",
        tags: ["source:local-test"],
      },
    ]);
    const found = await client.searchKnowledgeBank(knowledgeBankId, {
      query: "authoritative local verification code",
      tags: ["source:local-test"],
      tagsMatch: "all_strict",
      maxTokens: 256,
    });
    assert(
      JSON.stringify(found).includes(verificationCode),
      "Knowledge-bank search omitted the exact code",
    );
  });
} finally {
  if (memory) await memory.close();
  await client.deleteKnowledgeBank(knowledgeBankId).catch(() => {});
  await client.deleteBank(bankId).catch(() => {});
}

console.log(
  JSON.stringify(
    {
      baseUrl,
      allPassed: true,
      phases: results,
      totalDurationMs: Date.now() - startedAt,
    },
    null,
    2,
  ),
);
