import type { MemoryMetricEvent, MemoryMetrics } from "./types.js";

export class MemoryIntegrationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "MemoryIntegrationError";
  }
}

interface CacheEntry<T> {
  value: T;
  expires: number;
}

export class TtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();

  constructor(private readonly maxEntries: number) {}

  get(key: string): { value: T; fresh: boolean } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { value: entry.value, fresh: entry.expires > Date.now() };
  }

  set(key: string, value: T, ttlMs: number): void {
    if (ttlMs <= 0 || this.maxEntries <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, { value, expires: Date.now() + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(prefix?: string): void {
    if (!prefix) {
      this.entries.clear();
      return;
    }
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}

interface QueueJob {
  key: string;
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/** Bounded concurrency with strict per-document ordering and an idle barrier. */
export class KeyedSerialQueue {
  private readonly jobs: QueueJob[] = [];
  private readonly activeKeys = new Set<string>();
  private running = 0;
  private closed = false;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly concurrency: number,
    private readonly maxQueue: number,
  ) {}

  get pending(): number {
    return this.jobs.length + this.running;
  }

  async enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    if (this.closed) {
      throw new MemoryIntegrationError(
        "The memory queue is closed",
        "QUEUE_CLOSED",
      );
    }
    if (this.pending >= this.maxQueue) {
      throw new MemoryIntegrationError(
        `The memory queue is full (${this.maxQueue} outstanding writes)`,
        "QUEUE_FULL",
      );
    }
    return new Promise<T>((resolve, reject) => {
      this.jobs.push({
        key,
        task: task as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  private pump(): void {
    while (this.running < this.concurrency) {
      const index = this.jobs.findIndex((job) => !this.activeKeys.has(job.key));
      if (index < 0) break;
      const [job] = this.jobs.splice(index, 1);
      if (!job) break;
      this.running += 1;
      this.activeKeys.add(job.key);
      void this.run(job);
    }
    this.checkIdle();
  }

  private async run(job: QueueJob): Promise<void> {
    try {
      const value = await job.task();
      job.resolve(value);
    } catch (error) {
      job.reject(error);
    } finally {
      this.running -= 1;
      this.activeKeys.delete(job.key);
      this.pump();
    }
  }

  private checkIdle(): void {
    if (this.pending !== 0) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  async flush(): Promise<void> {
    if (this.pending === 0) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
      this.checkIdle();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }
}

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as {
    statusCode?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  const value =
    candidate.statusCode ?? candidate.status ?? candidate.response?.status;
  return typeof value === "number" ? value : undefined;
}

export function isRetryable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: string; code?: string };
  if (candidate.name === "AbortError") return false;
  if (candidate.name === "TimeoutError" || candidate.code === "ETIMEDOUT")
    return true;
  const status = errorStatus(error);
  if (status !== undefined) {
    return [408, 425, 429, 500, 502, 503, 504].includes(status);
  }
  if (candidate.name === "TypeError") {
    const message = error instanceof Error ? error.message : "";
    return /fetch|network|socket|connect|dns|reset|timeout/i.test(message);
  }
  return true;
}

function delayFor(attempt: number, baseMs: number, maxMs: number): number {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.max(0, Math.round(exponential * (0.8 + Math.random() * 0.4)));
}

async function sleep(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    function aborted() {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    }
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

async function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", aborted, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

export interface ReliableCallOptions<T> {
  fn: (signal: AbortSignal | undefined, attempt: number) => Promise<T>;
  signal?: AbortSignal;
  timeoutMs: number;
  retries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  onRetry?: (error: unknown, attempt: number) => void;
}

export async function reliableCall<T>({
  fn,
  signal,
  timeoutMs,
  retries,
  retryBaseDelayMs,
  retryMaxDelayMs,
  onRetry,
}: ReliableCallOptions<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    signal?.throwIfAborted();
    const signals = [signal];
    if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
    const attemptSignal = signals.length
      ? AbortSignal.any(
          signals.filter((item): item is AbortSignal => Boolean(item)),
        )
      : undefined;
    try {
      return await raceWithSignal(
        Promise.resolve().then(() => fn(attemptSignal, attempt)),
        attemptSignal,
      );
    } catch (error) {
      if (attempt > retries || signal?.aborted || !isRetryable(error))
        throw error;
      onRetry?.(error, attempt);
      await sleep(delayFor(attempt, retryBaseDelayMs, retryMaxDelayMs), signal);
    }
  }
}

export function initialMetrics(): MemoryMetrics {
  return {
    turns: 0,
    recallAttempts: 0,
    recallFailures: 0,
    recallCacheHits: 0,
    reflectAttempts: 0,
    reflectFailures: 0,
    retainAttempts: 0,
    retainFailures: 0,
    retainQueued: 0,
    sessionAttempts: 0,
    sessionFailures: 0,
    retries: 0,
    totalDurationMs: 0,
  };
}

export function recordMetric(
  metrics: MemoryMetrics,
  event: MemoryMetricEvent,
): void {
  metrics.totalDurationMs += event.durationMs;
  if (event.outcome === "retry") {
    metrics.retries += 1;
    return;
  }
  if (event.outcome === "cache_hit" || event.outcome === "stale") {
    if (event.phase === "recall") metrics.recallCacheHits += 1;
    return;
  }
  if (event.outcome === "queued") {
    if (event.phase === "retain") metrics.retainQueued += 1;
    return;
  }
  const failed = event.outcome === "error";
  if (event.phase === "recall") {
    metrics.recallAttempts += 1;
    if (failed) metrics.recallFailures += 1;
  } else if (event.phase === "reflect") {
    metrics.reflectAttempts += 1;
    if (failed) metrics.reflectFailures += 1;
  } else if (event.phase === "retain") {
    metrics.retainAttempts += 1;
    if (failed) metrics.retainFailures += 1;
  } else if (event.phase === "session") {
    metrics.sessionAttempts += 1;
    if (failed) metrics.sessionFailures += 1;
  }
}
