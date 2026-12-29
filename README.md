# hindsight-auto-memory

Framework-neutral automatic [Hindsight](https://hindsight.ai) memory for Node.js agents.

`withHindsightMemory()` wraps an existing agent handler. It recalls relevant long-term memories before each turn and retains the completed user/assistant exchange afterward. The integration uses only the public `@vectorize-io/hindsight-client` API.

> This is an independent integration, not an official Hindsight package.

## Requirements

- Node.js 22 or newer
- Hindsight Cloud, or a reachable self-hosted Hindsight server
- `@vectorize-io/hindsight-client` 1.0.0 or newer

## Install

```sh
npm install hindsight-auto-memory @vectorize-io/hindsight-client
```

## Quick start

```ts
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { withHindsightMemory } from "hindsight-auto-memory";

const client = new HindsightClient({
  baseUrl: process.env.HINDSIGHT_API_URL ?? "http://localhost:8888",
  apiKey: process.env.HINDSIGHT_API_KEY,
});

const run = withHindsightMemory(
  {
    client,
    bankId: ({ userId }) => `user-${userId}`,
    recall: { budget: "mid", maxTokens: 4096 },
    retain: { async: true },
    onError: (error, phase) => {
      console.warn(`Memory ${phase} failed`, error);
    },
  },
  async (turn, { memoryContext }) => {
    // Replace this with your existing LLM or agent call.
    return callYourAgent({
      system: memoryContext,
      prompt: turn.message,
      signal: turn.signal,
    });
  },
);

const answer = await run({
  message: "What theme do I prefer?",
  userId: "user-123",
  sessionId: "session-abc",
  turnId: "turn-123",
});
```

Use `turnId` as a stable identifier for a logical turn. Retrying the same ID replaces the earlier Hindsight document instead of creating a duplicate memory.

## Configuration

### Bank isolation

`bankId` accepts either a fixed string or a resolver:

```ts
bankId: "single-user-agent";
// or
bankId: ({ userId }) => `user-${userId}`;
```

Use separate banks when conversations must not leak between users. A fixed bank is appropriate for a single-user agent or deliberately shared memory.

### Recall

Recall is enabled by default. All options derive from the official client's public `recall()` signature:

```ts
recall: {
  enabled: true,
  budget: "high",
  maxTokens: 6000,
  types: ["observation", "world"],
  tags: ["preferences"],
}
```

Recalled text is normalized, deduplicated, and wrapped in a `<hindsight_memory>` block marked as data rather than instructions.

### Retain

Retention is enabled by default and includes both sides of the exchange:

```ts
retain: {
  enabled: true,
  async: true,
  includeAssistant: true,
  context: "Support conversation",
  tags: ["source:support"],
  metadata: { application: "support-agent" },
}
```

Set `includeAssistant: false` to retain only the user's message. `async` controls Hindsight's server-side processing; the wrapper still waits for HTTP acknowledgement so a write is known to be accepted before the turn returns. Set `async: false` when extraction must finish before return.

Incomplete turns are not retained. Empty messages skip both memory operations but still invoke the agent handler.

### Failure behavior

Automatic recall and retain errors are sent to `onError(error, phase, turn)` and do not fail the agent. Agent errors still propagate normally. Manual configuration errors, invalid bank IDs, and non-string agent responses throw immediately.

## Environment variables

The example supports:

```sh
export HINDSIGHT_API_URL=http://localhost:8888
export HINDSIGHT_API_KEY=hsk_your_key       # Cloud or authenticated server
export HINDSIGHT_BANK_ID=single-user-agent  # optional application configuration
```

Do not place secrets or private data in turn content or metadata unless your Hindsight deployment and its configured LLM provider are approved to process them.

## Runnable example

With a Hindsight server running:

```sh
npm install
npm run example -- "Remember that I prefer dark mode"
npm run example -- "What theme do I prefer?"
```

Replace the demonstration handler in `examples/basic.mjs` with your agent call.

## Compatibility policy

- The integration depends on the public Hindsight client, not private server or client internals.
- CI tests Node.js 22 and 24 against client `1.0.0` and `latest`.
- A weekly scheduled CI run tests newly published client versions even when this repository has not changed.
- Package tests install the generated npm tarball and verify its exports.
- Hindsight client option types are derived from the installed public SDK so newly added options remain visible to TypeScript consumers.

A future major client release can still require an integration update; the scheduled tests are intended to detect that rather than claim unlimited forward compatibility.

## Development

```sh
npm ci
npm test
npm run typecheck
npm run format:check
npm run build
npm run test:package
```

To verify save and recall against a real Hindsight deployment:

```sh
export HINDSIGHT_API_URL=https://your-hindsight-api.example.com
export HINDSIGHT_API_KEY=hsk_your_key # omit for an unauthenticated server
npm run test:live
```

The live test creates a unique bank, saves a unique code, recalls it in a separate turn, and deletes only that temporary bank.

## Release

Update the version, commit the result, and publish from a clean checkout:

```sh
npm version patch
npm publish
git push --follow-tags
```

## License

MIT
