# hindsight-auto-memory

Framework-neutral automatic [Hindsight](https://hindsight.ai/oss/) memory for Node.js agents.

`withHindsightMemory()` wraps an existing agent handler. It recalls relevant long-term memories before each turn and retains the completed exchange afterward. `createHindsightMemory()` adds parallel reflect and mental-model loading, live sessions, caching, retries, timeouts, bounded background writes, operation polling, metrics, and the complete generated Hindsight SDK.

> This is an independent integration, not an official Hindsight package.

## Requirements

- Node.js 22 or newer
- Hindsight Cloud, or a reachable self-hosted Hindsight server
- `@vectorize-io/hindsight-client` 1.4.1 or newer

## Install

```sh
npm install hindsight-auto-memory @vectorize-io/hindsight-client
```

## Quick start

```ts
import {
  createHindsightClients,
  createHindsightMemory,
} from "hindsight-auto-memory";

const { client, apiClient, sdk } = createHindsightClients({
  baseUrl: process.env.HINDSIGHT_API_URL ?? "http://localhost:8888",
  apiKey: process.env.HINDSIGHT_API_KEY,
  userAgent: "my-agent/1.0.0",
});

const memory = createHindsightMemory({
  client,
  apiClient,
  sdk,
  bankId: ({ userId }) => `user-${userId}`,
  autoTags: true,
  recall: {
    budget: "mid",
    maxTokens: 4096,
    cacheTtlMs: 30_000,
    staleIfError: true,
  },
  retain: {
    async: true,
    background: true,
    fullHistory: true,
    maxConcurrent: 2,
    maxQueue: 1_000,
  },
  onError: (error, phase) => {
    console.warn(`Memory ${phase} failed`, error);
  },
});

const run = memory.wrap(async (turn, { memoryContext }) => {
  return callYourAgent({
    system: memoryContext,
    prompt: turn.message,
    signal: turn.signal,
  });
});

const answer = await run({
  message: "What theme do I prefer?",
  history: [],
  userId: "user-123",
  sessionId: "session-abc",
  turnId: "turn-123",
  timestamp: new Date(),
});

await memory.flush(); // required for local background writes during shutdown
await memory.close();
```

The original `withHindsightMemory(options, handler)` API remains available. New features are opt-in except for safer timeout/retry defaults and deterministic async operation IDs.

## Feature coverage

### Automatic per-turn memory

| Capability                         | Configuration                 | Default                     |
| ---------------------------------- | ----------------------------- | --------------------------- |
| Four-strategy recall               | `recall`                      | Enabled, `mid`, 4096 tokens |
| Hindsight reflect                  | `reflect.enabled`             | Disabled for low latency    |
| Direct mental-model reads          | `mentalModels.ids`            | Disabled                    |
| Live sessions and thoughts         | `sessions.enabled`            | Disabled                    |
| Structured full-history retention  | `retain.fullHistory`          | `false`                     |
| Automatic user/session tags        | `autoTags`                    | `false`                     |
| Timestamp propagation              | `turn.timestamp`              | Omitted                     |
| In-flight request deduplication    | Automatic                     | Enabled                     |
| TTL and stale-on-error caching     | `cacheTtlMs`, `staleIfError`  | Disabled                    |
| Transient retries                  | `retries`, `retryBaseDelayMs` | 2 extra attempts            |
| Per-attempt timeouts               | `timeoutMs`                   | 10–120 seconds by operation |
| Ordered background retention       | `retain.background`           | `false`                     |
| Bounded write queue                | `maxConcurrent`, `maxQueue`   | 2 / 1000                    |
| Prompt-ready untrusted-data blocks | Automatic                     | Enabled                     |
| Metrics and phase timings          | `getMetrics()`, `onMetric`    | Enabled                     |

### Complete Hindsight API access

`memory.client` exposes the high-level official client. `memory.sdk` and `memory.apiClient` expose the generated SDK for the remaining public APIs, including:

- Banks, aliases, profiles, configuration, dispositions, missions, entity labels, Memory Defense, and MCP settings
- Retain, batch/file ingestion, recall, reflect, observations, and consolidation
- Directives and mental models, including refresh, dry-run refresh, history, and structured output
- Pages, folders, hybrid search, and Markdown export
- Knowledge banks and multimodal documents
- Documents, memories, entities, graphs, tags, and curation
- Live sessions, turns, thoughts, and session search
- Operations, cancellation, retry, and progress
- Webhooks and delivery history
- Bank templates, transfer, export, import, and clone
- Audit logs, LLM traces, health, readiness, and metrics

```ts
const banks = await memory.sdk.listBanks({
  client: memory.apiClient,
  throwOnError: true,
});

const consolidation = await memory.sdk.triggerConsolidation({
  client: memory.apiClient,
  path: { bank_id: "user-user-123" },
  body: {},
  throwOnError: true,
});

await memory.waitForOperation(
  "user-user-123",
  consolidation.data.operation_id,
  { timeoutMs: 120_000 },
);
```

Use `memory.getCapabilities()` to read the server's actual version and enabled feature flags before using deployment-specific APIs.

## Configuration

### Isolation and tags

Use separate banks for hard isolation. For a deliberately shared bank, `autoTags: true` adds `user:<id>` and `session:<id>` to retention, scopes recall/reflect with `any_strict`, and creates user-level observation scopes. Explicit `turn.tags`, `recall.tags`, `retain.tags`, and `reflect.tags` are merged rather than replaced.

```ts
const memory = createHindsightMemory({
  client,
  bankId: "shared-assistant",
  autoTags: true,
  recall: { tagsMatch: "any_strict" },
});
```

Never use non-strict `any` or `all` matching for fully partitioned user data: those modes also include untagged memories.

### Structured retention

With `retain.fullHistory: true`, the wrapper retains `turn.history` plus the current user/assistant exchange as a JSON conversation. A session ID produces the stable document ID `session:<sessionId>`. Without full history, `turnId` remains the document ID, preserving the original behavior.

For growing documents, use `retain.updateMode: "append"` to send only the new content and let Hindsight delta-retain it. Supply a stable `operationId` for asynchronous retries; otherwise the wrapper derives one deterministically from the bank, document, and content.

### Parallel recall, reflect, and mental models

```ts
const memory = createHindsightMemory({
  client,
  bankId: "shared-assistant",
  recall: { budget: "low", cacheTtlMs: 15_000 },
  reflect: {
    enabled: true,
    budget: "low",
    includeFacts: true,
    cacheTtlMs: 15_000,
  },
  mentalModels: {
    ids: ({ userId }) => [`profile-${userId}`],
    detail: "content",
    cacheTtlMs: 60_000,
  },
});

const run = memory.wrap(async (turn, context) => {
  // context.memories, context.reflection, context.mentalModels,
  // context.thoughts, and context.memoryContext are all available.
  return callYourAgent({ system: context.memoryContext, prompt: turn.message });
});
```

Recall and direct mental-model reads are appropriate for routine turns. Reflect runs an agentic loop and costs more; leave it off for simple context injection.

### Live sessions

```ts
const memory = createHindsightMemory({
  client,
  apiClient,
  sdk,
  bankId: "shared-assistant",
  autoTags: true,
  sessions: {
    enabled: true,
    document: true,
    thoughts: true,
    dropSavedTurns: false,
    indexToolOutput: true,
  },
});
```

Each turn needs a `sessionId`. The wrapper appends stable user and assistant message IDs, marks the assistant append as `turn_end`, acknowledges delivered thoughts, and exposes thoughts to the agent. Session mode uses Hindsight's session document pipeline instead of a separate retain call.

### Reliability and performance

- **Caching:** identical in-flight reads are coalesced. Successful reads can be cached by TTL; a failed refresh may optionally use stale data. Successful writes invalidate that bank's caches.
- **Retries:** network failures, timeouts, HTTP 408/425/429, and transient 5xx responses use bounded exponential backoff with jitter. Caller cancellation and deterministic 4xx failures are not retried.
- **Timeouts:** enforced locally even if a custom client ignores its abort signal.
- **Backpressure:** writes to one document are strictly ordered, while unrelated documents can proceed concurrently.
- **Background writes:** `retain.background: true` returns after local queueing, not after server acknowledgement. The queue is in-memory, so call `flush()` and `close()` during graceful shutdown. Use the default foreground mode when the response must confirm that Hindsight accepted the write.
- **Operations:** `waitForOperation()` polls pending/processing work, returns completed results, and throws on failure, cancellation, or timeout.
- **Metrics:** `memory.getMetrics()` returns counters; `onMetric` provides per-operation events and `context.timings` provides per-turn phase durations.

## Nod integration

Nod already has a built-in private owner-memory system; this package does not replace it or claim a supported Nod memory-provider API. To add Hindsight as external long-term memory, connect Nod to a bank-scoped Hindsight MCP endpoint:

```text
http://localhost:8888/mcp/nod-owner/
```

In Nod, open **Apps → Connect MCP**, enter that URL, and configure authentication in the private setup dialog. Keep API keys out of chat and out of the URL. Nod continues to enforce its own trust checks for connected tools. Use separate bank IDs for separate owners and restrict available MCP tools in the bank configuration as appropriate.

## Failure behavior

Automatic recall, reflect, mental-model, session, and retain errors are sent to `onError(error, phase, turn)` and do not fail the agent. Agent errors still propagate normally. Invalid configuration, invalid bank IDs, and non-string agent responses throw immediately. `waitForOperation()` throws on failed, cancelled, or timed-out operations.

Empty messages skip memory operations but still invoke the agent. Incomplete turns are not retained.

## Environment variables

```sh
export HINDSIGHT_API_URL=http://localhost:8888
export HINDSIGHT_API_KEY=hsk_your_key       # Cloud or authenticated server
export HINDSIGHT_BANK_ID=single-user-agent  # optional application configuration
```

Do not place secrets or private data in turn content or metadata unless your Hindsight deployment and its configured LLM provider are approved to process them.

## Runnable examples

```sh
npm install
npm run example -- "Remember that I prefer dark mode"
npm run example -- "What theme do I prefer?"
```

`examples/full.mjs` demonstrates client creation, bank configuration, richer memory options, and operation access. Replace demonstration handlers with your agent call.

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

For comprehensive verification of bank configuration, full history, strict tags, caching, consolidation, reflect, mental models, pages, sessions, and knowledge banks:

```sh
HINDSIGHT_API_URL=http://localhost:8888 npm run test:live:full
```

The comprehensive script also deletes its temporary banks. Local LLM extraction can exceed 15 seconds, so retain defaults to a 120-second attempt timeout, matching Hindsight's own provider timeout default; override `retain.timeoutMs` for your deployment.

## Compatibility policy

- The integration depends on the public Hindsight client and generated SDK, not private server internals.
- CI tests Node.js 22 and 24 against client `1.4.1` and `latest`.
- A weekly scheduled CI run tests newly published client versions.
- Package tests install the generated npm tarball and verify its exports.
- Newer client options remain visible to TypeScript consumers because operation types derive from the installed SDK.

A future major client release can still require an integration update; scheduled tests detect that rather than claiming unlimited forward compatibility.

## License

MIT
