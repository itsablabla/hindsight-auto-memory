import { randomUUID } from "node:crypto";
import { sdk as generatedSdk } from "@vectorize-io/hindsight-client";
import type {
  HindsightAgentHandler,
  HindsightAgentRunner,
  HindsightMemoryContext,
  HindsightMemoryOptions,
  MemoryMetricEvent,
  MemoryMetrics,
  MemoryPhase,
  MemoryThought,
  MemoryTurn,
  OperationStatus,
  RecallResponse,
  ReflectResponse,
  RetainResponse,
  VersionResponse,
  WaitForOperationOptions,
} from "./types.js";
import {
  KeyedSerialQueue,
  MemoryIntegrationError,
  TtlCache,
  initialMetrics,
  recordMetric,
  reliableCall,
} from "./reliability.js";
import {
  automaticObservationScopes,
  formatMemoryContext,
  mergeTags,
  nonEmpty,
  operationIdFor,
  resolveBankId,
  retainContent,
  retainDocumentId,
  stableStringify,
  turnTags,
} from "./utils.js";

interface CachedValue<T> {
  value: T;
  cached: boolean;
}

function defaultErrorHandler(error: unknown, phase: MemoryPhase): void {
  console.warn(`[hindsight-auto-memory] ${phase} failed:`, error);
}

function isoTimestamp(value: string | Date | undefined): string | undefined {
  if (!value) return undefined;
  return value instanceof Date ? value.toISOString() : value;
}

export class HindsightMemory {
  readonly client: HindsightMemoryOptions["client"];
  readonly apiClient: HindsightMemoryOptions["apiClient"];
  readonly sdk: NonNullable<HindsightMemoryOptions["sdk"]>;

  private readonly recallCache: TtlCache<RecallResponse>;
  private readonly reflectCache: TtlCache<ReflectResponse>;
  private readonly modelCache: TtlCache<
    Awaited<
      ReturnType<
        NonNullable<HindsightMemoryOptions["client"]["getMentalModel"]>
      >
    >
  >;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly queue: KeyedSerialQueue;
  private readonly metrics = initialMetrics();
  private closed = false;

  constructor(private readonly options: HindsightMemoryOptions) {
    if (
      !options?.client ||
      typeof options.client.recall !== "function" ||
      typeof options.client.retain !== "function"
    ) {
      throw new TypeError("A compatible Hindsight client is required");
    }
    if (!options.bankId) throw new TypeError("bankId is required");
    this.client = options.client;
    this.apiClient = options.apiClient;
    this.sdk = options.sdk ?? generatedSdk;
    const cacheEntries = options.reliability?.cacheMaxEntries ?? 256;
    this.recallCache = new TtlCache(cacheEntries);
    this.reflectCache = new TtlCache(cacheEntries);
    this.modelCache = new TtlCache(cacheEntries);
    this.queue = new KeyedSerialQueue(
      options.retain?.maxConcurrent ?? 2,
      options.retain?.maxQueue ?? 1000,
    );
  }

  wrap(agent: HindsightAgentHandler): HindsightAgentRunner {
    if (typeof agent !== "function") {
      throw new TypeError("The agent handler must be a function");
    }
    const run = (async (turn: MemoryTurn) =>
      this.executeTurn(turn, agent)) as HindsightAgentRunner;
    run.flush = () => this.flush();
    run.close = () => this.close();
    run.clearCache = (bankId?: string) => this.clearCache(bankId);
    run.getMetrics = () => this.getMetrics();
    return run;
  }

  async flush(): Promise<void> {
    await this.queue.flush();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue.close();
  }

  clearCache(bankId?: string): void {
    const prefix = bankId ? `${bankId}\0` : undefined;
    this.recallCache.clear(prefix);
    this.reflectCache.clear(prefix);
    this.modelCache.clear(prefix);
  }

  getMetrics(): MemoryMetrics {
    return { ...this.metrics };
  }

  async getCapabilities(signal?: AbortSignal): Promise<VersionResponse> {
    if (typeof this.client.getVersion !== "function") {
      throw new TypeError("The configured client does not expose getVersion()");
    }
    return reliableCall({
      fn: (attemptSignal) => this.client.getVersion!({ signal: attemptSignal }),
      signal,
      timeoutMs: this.options.reliability?.timeoutMs ?? 10_000,
      retries: this.options.reliability?.retries ?? 2,
      retryBaseDelayMs: this.options.reliability?.retryBaseDelayMs ?? 100,
      retryMaxDelayMs: this.options.reliability?.retryMaxDelayMs ?? 1_000,
    });
  }

  async waitForOperation(
    bankId: string,
    operationId: string,
    options: WaitForOperationOptions = {},
  ): Promise<OperationStatus> {
    if (!this.apiClient || typeof this.sdk.getOperationStatus !== "function") {
      throw new TypeError("apiClient and sdk.getOperationStatus are required");
    }
    const timeoutMs = options.timeoutMs ?? 60_000;
    const pollIntervalMs = options.pollIntervalMs ?? 1_000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      options.signal?.throwIfAborted();
      const response = await reliableCall({
        fn: (attemptSignal) =>
          this.sdk.getOperationStatus({
            client: this.apiClient!,
            path: { bank_id: bankId, operation_id: operationId },
            query: { include_payload: options.includePayload ?? false },
            signal: attemptSignal,
            throwOnError: true,
          }),
        signal: options.signal,
        timeoutMs: Math.min(
          this.options.reliability?.timeoutMs ?? 10_000,
          Math.max(1, deadline - Date.now()),
        ),
        retries: this.options.reliability?.retries ?? 2,
        retryBaseDelayMs: this.options.reliability?.retryBaseDelayMs ?? 100,
        retryMaxDelayMs: this.options.reliability?.retryMaxDelayMs ?? 1_000,
      });
      const status = response.data as OperationStatus;
      if (status.status === "completed") return status;
      if (status.status === "failed" || status.status === "cancelled") {
        throw new MemoryIntegrationError(
          status.error_message ?? `Hindsight operation ${status.status}`,
          status.status === "failed"
            ? "OPERATION_FAILED"
            : "OPERATION_CANCELLED",
        );
      }
      if (Date.now() >= deadline) {
        throw new MemoryIntegrationError(
          `Timed out waiting for Hindsight operation ${operationId}`,
          "OPERATION_TIMEOUT",
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  private reportError(
    error: unknown,
    phase: MemoryPhase,
    turn: MemoryTurn,
  ): void {
    try {
      (this.options.onError ?? defaultErrorHandler)(error, phase, turn);
    } catch {
      // Error reporting is observability only and must not break the agent turn.
    }
  }

  private emit(
    phase: MemoryPhase,
    outcome: MemoryMetricEvent["outcome"],
    durationMs: number,
    attempt = 1,
    cached = false,
    error?: unknown,
  ): void {
    const event = { phase, outcome, durationMs, attempt, cached, error };
    recordMetric(this.metrics, event);
    try {
      this.options.onMetric?.(event);
    } catch {
      // Metrics are observability only.
    }
  }

  private reliabilityFor(
    phase: MemoryPhase,
    timeoutMs?: number,
    retries?: number,
  ) {
    const defaultTimeout =
      phase === "reflect"
        ? 60_000
        : phase === "retain"
          ? 120_000
          : phase === "session"
            ? 15_000
            : 10_000;
    return {
      timeoutMs:
        timeoutMs ?? this.options.reliability?.timeoutMs ?? defaultTimeout,
      retries: retries ?? this.options.reliability?.retries ?? 2,
      retryBaseDelayMs: this.options.reliability?.retryBaseDelayMs ?? 100,
      retryMaxDelayMs: this.options.reliability?.retryMaxDelayMs ?? 1_000,
    };
  }

  private async executeTurn(
    turn: MemoryTurn,
    agent: HindsightAgentHandler,
  ): Promise<string> {
    if (this.closed)
      throw new MemoryIntegrationError(
        "The memory runtime is closed",
        "RUNTIME_CLOSED",
      );
    if (typeof turn.message !== "string") {
      throw new TypeError("The user message must be a string");
    }
    this.metrics.turns += 1;
    const bankId = resolveBankId(this.options.bankId, turn);
    let memories: HindsightMemoryContext["memories"] = [];
    let reflection: HindsightMemoryContext["reflection"];
    let mentalModels: HindsightMemoryContext["mentalModels"] = [];
    let thoughts: MemoryThought[] = [];
    let operationIds: string[] = [];
    let fromCache = false;
    const timings: HindsightMemoryContext["timings"] = {};
    const sessionTurnId = turn.turnId ?? `turn-${randomUUID()}`;
    let ackedThought = 0;

    if (nonEmpty(turn.message) && this.options.sessions?.enabled) {
      const appended = await this.appendSession(
        bankId,
        turn,
        sessionTurnId,
        "user",
        turn.message,
        false,
        0,
      );
      thoughts = appended;
      ackedThought = Math.max(0, ...thoughts.map((thought) => thought.seq));
    }

    if (nonEmpty(turn.message)) {
      const contextJobs: Array<Promise<void>> = [];
      const { enabled: recallEnabled = true } = this.options.recall ?? {};
      if (recallEnabled) {
        contextJobs.push(
          (async () => {
            const started = performance.now();
            try {
              const result = await this.recall(bankId, turn);
              memories = result.value.results ?? [];
              fromCache ||= result.cached;
            } catch (error) {
              this.reportError(error, "recall", turn);
            } finally {
              timings.recall = performance.now() - started;
            }
          })(),
        );
      }

      if (this.options.reflect?.enabled) {
        contextJobs.push(
          (async () => {
            const started = performance.now();
            try {
              const result = await this.reflect(bankId, turn);
              reflection = result.value;
              fromCache ||= result.cached;
            } catch (error) {
              this.reportError(error, "reflect", turn);
            } finally {
              timings.reflect = performance.now() - started;
            }
          })(),
        );
      }

      if (this.options.mentalModels) {
        contextJobs.push(
          (async () => {
            const started = performance.now();
            try {
              const result = await this.loadMentalModels(bankId, turn);
              mentalModels = result.map((entry) => entry.value);
              fromCache ||= result.some((entry) => entry.cached);
            } catch (error) {
              this.reportError(error, "mental_models", turn);
            } finally {
              timings.mental_models = performance.now() - started;
            }
          })(),
        );
      }
      await Promise.all(contextJobs);
    }

    const response = await agent(turn, {
      bankId,
      memories,
      reflection,
      mentalModels,
      thoughts,
      operationIds,
      memoryContext: formatMemoryContext({
        memories,
        reflection,
        mentalModels,
        thoughts,
      }),
      fromCache,
      timings,
    });
    if (typeof response !== "string") {
      throw new TypeError("The assistant response must be a string");
    }

    if (nonEmpty(turn.message) && this.options.sessions?.enabled) {
      const appended = await this.appendSession(
        bankId,
        turn,
        sessionTurnId,
        "assistant",
        response,
        true,
        ackedThought,
      );
      thoughts.push(...appended);
    } else if (
      nonEmpty(turn.message) &&
      (this.options.retain?.enabled ?? true)
    ) {
      const operationId = await this.retain(bankId, turn, response);
      if (operationId) operationIds.push(operationId);
    }

    return response;
  }

  private recall(
    bankId: string,
    turn: MemoryTurn,
  ): Promise<CachedValue<RecallResponse>> {
    const {
      enabled: _enabled,
      cacheTtlMs = 0,
      staleIfError = false,
      timeoutMs,
      retries,
      ...recallConfig
    } = this.options.recall ?? {};
    const automatic = turnTags(turn, this.options.autoTags ?? false);
    const tags = mergeTags(recallConfig.tags, automatic);
    if (tags.length) recallConfig.tags = tags;
    if (this.options.autoTags && automatic.length) {
      recallConfig.tagsMatch = recallConfig.tagsMatch ?? "any_strict";
    }
    const sdkOptions = {
      ...recallConfig,
      budget: recallConfig.budget ?? "mid",
      maxTokens: recallConfig.maxTokens ?? 4096,
    };
    const queryTimestamp =
      recallConfig.queryTimestamp ?? isoTimestamp(turn.timestamp);
    if (queryTimestamp !== undefined)
      sdkOptions.queryTimestamp = queryTimestamp;
    const key = `${bankId}\0${stableStringify({ query: turn.message, options: sdkOptions })}`;
    return this.cached("recall", key, cacheTtlMs, staleIfError, async () => {
      const started = performance.now();
      try {
        const response = await reliableCall({
          fn: (signal) =>
            this.client.recall(bankId, turn.message, { ...sdkOptions, signal }),
          signal: turn.signal,
          ...this.reliabilityFor("recall", timeoutMs, retries),
          onRetry: (error, attempt) =>
            this.emit("recall", "retry", 0, attempt, false, error),
        });
        this.emit("recall", "success", performance.now() - started);
        return response;
      } catch (error) {
        this.emit(
          "recall",
          "error",
          performance.now() - started,
          1,
          false,
          error,
        );
        throw error;
      }
    });
  }

  private reflect(
    bankId: string,
    turn: MemoryTurn,
  ): Promise<CachedValue<ReflectResponse>> {
    if (typeof this.client.reflect !== "function") {
      throw new TypeError("The configured client does not expose reflect()");
    }
    const {
      enabled: _enabled,
      cacheTtlMs = 0,
      staleIfError = false,
      timeoutMs,
      retries,
      ...reflectConfig
    } = this.options.reflect ?? {};
    const automatic = turnTags(turn, this.options.autoTags ?? false);
    const tags = mergeTags(reflectConfig.tags, automatic);
    if (tags.length) reflectConfig.tags = tags;
    if (this.options.autoTags && automatic.length) {
      reflectConfig.tagsMatch = reflectConfig.tagsMatch ?? "any_strict";
    }
    const key = `${bankId}\0${stableStringify({ query: turn.message, options: reflectConfig })}`;
    return this.cached("reflect", key, cacheTtlMs, staleIfError, async () => {
      const started = performance.now();
      try {
        const response = await reliableCall({
          fn: (signal) =>
            this.client.reflect!(bankId, turn.message, {
              ...reflectConfig,
              signal,
            }),
          signal: turn.signal,
          ...this.reliabilityFor("reflect", timeoutMs, retries),
          onRetry: (error, attempt) =>
            this.emit("reflect", "retry", 0, attempt, false, error),
        });
        this.emit("reflect", "success", performance.now() - started);
        return response;
      } catch (error) {
        this.emit(
          "reflect",
          "error",
          performance.now() - started,
          1,
          false,
          error,
        );
        throw error;
      }
    });
  }

  private async loadMentalModels(bankId: string, turn: MemoryTurn) {
    if (typeof this.client.getMentalModel !== "function") {
      throw new TypeError(
        "The configured client does not expose getMentalModel()",
      );
    }
    const config = this.options.mentalModels!;
    const ids = [
      ...new Set(
        typeof config.ids === "function" ? config.ids(turn) : config.ids,
      ),
    ];
    return Promise.all(
      ids.map(async (id) => {
        const {
          cacheTtlMs = 60_000,
          staleIfError = true,
          timeoutMs,
          retries,
          detail = "content",
        } = config;
        const key = `${bankId}\0${stableStringify({ id, detail })}`;
        return this.cached("mental_models", key, cacheTtlMs, staleIfError, () =>
          reliableCall({
            fn: (signal) =>
              this.client.getMentalModel!(bankId, id, { detail, signal }),
            signal: turn.signal,
            ...this.reliabilityFor("mental_models", timeoutMs, retries),
            onRetry: (error, attempt) =>
              this.emit("mental_models", "retry", 0, attempt, false, error),
          }),
        );
      }),
    );
  }

  private async cached<T>(
    phase: "recall" | "reflect" | "mental_models",
    key: string,
    ttlMs: number,
    staleIfError: boolean,
    loader: () => Promise<T>,
  ): Promise<CachedValue<T>> {
    const cache = (
      phase === "recall"
        ? this.recallCache
        : phase === "reflect"
          ? this.reflectCache
          : this.modelCache
    ) as TtlCache<T>;
    const entry = cache.get(key) as { value: T; fresh: boolean } | undefined;
    if (entry?.fresh) {
      this.emit(phase, "cache_hit", 0, 1, true);
      return { value: entry.value, cached: true };
    }
    const flightKey = `${phase}\0${key}`;
    const existing = this.inFlight.get(flightKey) as Promise<T> | undefined;
    if (existing) {
      this.emit(phase, "cache_hit", 0, 1, true);
      return { value: await existing, cached: true };
    }
    const promise = (async () => {
      try {
        const value = await loader();
        cache.set(key, value, ttlMs);
        return value;
      } catch (error) {
        if (entry && staleIfError) {
          this.emit(phase, "stale", 0, 1, true, error);
          return entry.value;
        }
        throw error;
      }
    })();
    this.inFlight.set(flightKey, promise);
    try {
      return { value: await promise, cached: false };
    } finally {
      this.inFlight.delete(flightKey);
    }
  }

  private async retain(
    bankId: string,
    turn: MemoryTurn,
    response: string,
  ): Promise<string | undefined> {
    const {
      enabled: _enabled,
      includeAssistant = true,
      fullHistory = false,
      background = false,
      maxConcurrent: _maxConcurrent,
      maxQueue: _maxQueue,
      timeoutMs,
      retries,
      ...retainConfig
    } = this.options.retain ?? {};
    const content = retainContent(
      turn,
      response,
      includeAssistant,
      fullHistory,
    );
    const documentId = retainDocumentId(
      turn,
      retainConfig.documentId,
      fullHistory,
      retainConfig.updateMode,
    );
    const automatic = turnTags(turn, this.options.autoTags ?? false);
    const tags = mergeTags(retainConfig.tags, automatic);
    if (tags.length) retainConfig.tags = tags;
    if (this.options.autoTags) {
      retainConfig.observationScopes =
        retainConfig.observationScopes ?? automaticObservationScopes(turn);
    }
    const metadata: Record<string, string> = {
      source: "hindsight-auto-memory",
      ...retainConfig.metadata,
      ...turn.metadata,
    };
    if (turn.sessionId) metadata.sessionId = turn.sessionId;
    if (turn.turnId) metadata.turnId = turn.turnId;
    const async = retainConfig.async ?? true;
    const operationId = async
      ? operationIdFor(
          bankId,
          documentId,
          content,
          turn.operationId ?? retainConfig.operationId,
        )
      : retainConfig.operationId;
    const started = performance.now();
    try {
      const job = this.queue.enqueue(
        `${bankId}\0${documentId ?? "ungrouped"}`,
        async () =>
          reliableCall({
            fn: (signal) =>
              this.client.retain(bankId, content, {
                ...retainConfig,
                async,
                operationId,
                context: retainConfig.context ?? "AI assistant conversation",
                documentId,
                timestamp: retainConfig.timestamp ?? turn.timestamp,
                metadata,
                signal,
              }),
            signal: turn.signal,
            ...this.reliabilityFor("retain", timeoutMs, retries),
            onRetry: (error, attempt) =>
              this.emit("retain", "retry", 0, attempt, false, error),
          }),
      );
      if (background) {
        this.emit("retain", "queued", 0);
        void job
          .then((result) => {
            this.clearCache(bankId);
            this.emit("retain", "success", performance.now() - started);
            return result;
          })
          .catch((error) => {
            this.emit(
              "retain",
              "error",
              performance.now() - started,
              1,
              false,
              error,
            );
            this.reportError(error, "retain", turn);
          });
        return operationId;
      }
      const result = await job;
      this.clearCache(bankId);
      this.emit("retain", "success", performance.now() - started);
      return (result as RetainResponse).operation_id ?? operationId;
    } catch (error) {
      this.emit(
        "retain",
        "error",
        performance.now() - started,
        1,
        false,
        error,
      );
      this.reportError(error, "retain", turn);
      return undefined;
    }
  }

  private async appendSession(
    bankId: string,
    turn: MemoryTurn,
    sessionTurnId: string,
    role: "user" | "assistant",
    content: string,
    turnEnd: boolean,
    ackedThought: number,
  ): Promise<MemoryThought[]> {
    if (!turn.sessionId) {
      this.reportError(
        new TypeError("sessions.enabled requires turn.sessionId"),
        "session",
        turn,
      );
      return [];
    }
    if (!this.apiClient || typeof this.sdk.appendSession !== "function") {
      this.reportError(
        new TypeError(
          "apiClient and sdk.appendSession are required for sessions",
        ),
        "session",
        turn,
      );
      return [];
    }
    const config = this.options.sessions!;
    const automatic = turnTags(turn, this.options.autoTags ?? false);
    const tags = mergeTags(config.tags, automatic);
    const metadata: Record<string, string> = {
      source: "hindsight-auto-memory",
      ...config.metadata,
      ...turn.metadata,
    };
    const started = performance.now();
    try {
      const response = await reliableCall({
        fn: (signal) =>
          this.sdk.appendSession({
            client: this.apiClient!,
            path: { bank_id: bankId, session_id: turn.sessionId! },
            body: {
              session: {
                thoughts: config.thoughts ?? false,
                document: config.document ?? true,
                drop_saved_turns: config.dropSavedTurns ?? false,
                index_tool_output: config.indexToolOutput ?? true,
                ...(tags.length ? { tags } : {}),
                context: config.context ?? "AI assistant conversation",
                metadata,
                ...(this.options.autoTags
                  ? {
                      observation_scopes:
                        config.observationScopes ??
                        automaticObservationScopes(turn),
                    }
                  : config.observationScopes
                    ? { observation_scopes: config.observationScopes }
                    : {}),
              },
              messages: [
                {
                  id: `${sessionTurnId}:${role}`,
                  role,
                  content,
                  ...(isoTimestamp(turn.timestamp)
                    ? { timestamp: isoTimestamp(turn.timestamp) }
                    : {}),
                },
              ],
              turn_end: turnEnd,
              acked_thought: ackedThought,
            },
            signal,
            throwOnError: true,
          }),
        signal: turn.signal,
        ...this.reliabilityFor("session", config.timeoutMs, config.retries),
        onRetry: (error, attempt) =>
          this.emit("session", "retry", 0, attempt, false, error),
      });
      this.clearCache(bankId);
      this.emit("session", "success", performance.now() - started);
      return (
        (response.data as { thoughts?: MemoryThought[] }).thoughts ?? []
      ).filter((thought) => thought.seq > ackedThought);
    } catch (error) {
      this.emit(
        "session",
        "error",
        performance.now() - started,
        1,
        false,
        error,
      );
      this.reportError(error, "session", turn);
      return [];
    }
  }
}

export function createHindsightMemory(
  options: HindsightMemoryOptions,
): HindsightMemory {
  return new HindsightMemory(options);
}

/** Backward-compatible functional wrapper around the richer runtime. */
export function withHindsightMemory(
  options: HindsightMemoryOptions,
  agent: HindsightAgentHandler,
): HindsightAgentRunner {
  return createHindsightMemory(options).wrap(agent);
}
