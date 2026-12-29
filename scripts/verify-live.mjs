import { randomUUID } from "node:crypto";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { withHindsightMemory } from "../dist/index.js";

const baseUrl = process.env.HINDSIGHT_API_URL;
if (!baseUrl) {
  throw new Error("Set HINDSIGHT_API_URL before running live verification");
}

const client = new HindsightClient({
  baseUrl,
  apiKey: process.env.HINDSIGHT_API_KEY,
  userAgent: "hindsight-auto-memory-live-verification/0.2.0",
});
const bankId = `hindsight-auto-memory-it-${randomUUID()}`;
const verificationCode = `ham-${randomUUID()}`;
const memoryErrors = [];

try {
  await client.createBank(bankId);

  const saveTurn = withHindsightMemory(
    {
      client,
      bankId,
      retain: { async: false },
      onError: (error, phase) => memoryErrors.push({ error, phase }),
    },
    async () => "Verification preference saved.",
  );
  await saveTurn({
    message: `Remember that my integration verification code is ${verificationCode}.`,
    turnId: `save-${randomUUID()}`,
    signal: AbortSignal.timeout(120_000),
  });
  if (memoryErrors.length > 0) throw memoryErrors[0].error;

  const recallTurn = withHindsightMemory(
    {
      client,
      bankId,
      retain: { enabled: false },
      onError: (error, phase) => memoryErrors.push({ error, phase }),
    },
    async (_turn, { memoryContext }) => memoryContext,
  );
  const recalled = await recallTurn({
    message: "What is my integration verification code?",
    turnId: `recall-${randomUUID()}`,
    signal: AbortSignal.timeout(120_000),
  });

  if (memoryErrors.length > 0) throw memoryErrors[0].error;
  if (!recalled.includes(verificationCode)) {
    throw new Error(
      "The second turn did not recall the code saved by the first turn",
    );
  }

  console.log(
    "Live verification passed: the second turn recalled the first turn's unique code.",
  );
} catch (error) {
  // Preserve the verification failure if cleanup also fails; otherwise a bad
  // credential on delete can mask the assertion or request that actually failed.
  try {
    await client.deleteBank(bankId);
  } catch (cleanupError) {
    console.warn("Temporary bank cleanup also failed:", cleanupError);
  }
  throw error;
}
await client.deleteBank(bankId);
