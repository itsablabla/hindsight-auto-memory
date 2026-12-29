import type {
  Client,
  HindsightClient,
  HindsightClientOptions,
  MentalModelResponse,
  RecallResponse,
  RecallResult,
  ReflectResponse,
  RetainResponse,
  VersionResponse,
  sdk as generatedSdk,
} from "@vectorize-io/hindsight-client";

/** The high-level public operations used automatically by this integration. */
export type HindsightMemoryClient = Pick<HindsightClient, "recall" | "retain"> &
  Partial<Pick<HindsightClient, "reflect" | "getMentalModel" | "getVersion">>;

export type HindsightRecallOptions = NonNullable<
  Parameters<HindsightClient["recall"]>[2]
>;
export type HindsightRetainOptions = NonNullable<
  Parameters<HindsightClient["retain"]>[2]
>;
export type HindsightReflectOptions = NonNullable<
  Parameters<HindsightClient["reflect"]>[2]
>;
export type HindsightMentalModelOptions = NonNullable<
  Parameters<HindsightClient["getMentalModel"]>[2]
>;
export type HindsightSdk = typeof generatedSdk;

export type MemoryPhase =
  "recall" | "reflect" | "mental_models" | "retain" | "session" | "operation";

export interface MemoryMessage {
  role: string;
  content: string;
  id?: string;
  timestamp?: string;
  [key: string]: unknown;
}

export interface MemoryTurn {
  /** Live user text used as the recall query and retained conversation input. */
  message: string;
  /** Earlier structured messages. Omit the current user/assistant exchange. */
  history?: MemoryMessage[];
  /** Application identifiers used by the bank resolver, tags, and metadata. */
  userId?: string;
  sessionId?: string;
  /** Stable logical turn identifier used for idempotent retention. */
  turnId?: string;
  /** When the user message occurred; enables temporal extraction and recall. */
  timestamp?: string | Date;
  /** Additional deterministic visibility tags. */
  tags?: string[];
  /** Additional string metadata attached to the retained turn. */
  metadata?: Record<string, string>;
  /** Optional caller-supplied UUID for idempotent async retain retries. */
  operationId?: string;
  /** Cancellation forwarded to public SDK operations. */
  signal?: AbortSignal;
}

export type BankIdResolver = string | ((turn: MemoryTurn) => string);

export interface OperationReliabilityConfig {
  /** Per-attempt timeout in milliseconds. Zero disables the local timeout. */
  timeoutMs?: number;
  /** Additional attempts after the first one for transient failures. */
  retries?: number;
}

export interface CacheConfig {
  /** Fresh-result lifetime. Zero disables caching. */
  cacheTtlMs?: number;
  /** Serve an expired cached result when the refresh fails. */
  staleIfError?: boolean;
}

export type RecallConfig = HindsightRecallOptions &
  OperationReliabilityConfig &
  CacheConfig & {
    /** Recall before every non-empty turn. Defaults to true. */
    enabled?: boolean;
  };

export type ReflectConfig = HindsightReflectOptions &
  OperationReliabilityConfig &
  CacheConfig & {
    /** Run Hindsight's agentic reflect loop. Defaults to false for low latency. */
    enabled?: boolean;
  };

export type RetainConfig = HindsightRetainOptions &
  OperationReliabilityConfig & {
    /** Retain each successfully completed, non-empty turn. Defaults to true. */
    enabled?: boolean;
    /** Include the assistant response with the user message. Defaults to true. */
    includeAssistant?: boolean;
    /** Retain structured history plus the current exchange as one JSON document. */
    fullHistory?: boolean;
    /** Return after queueing locally instead of awaiting HTTP acknowledgement. */
    background?: boolean;
    /** Maximum concurrent retain requests. Writes to one document stay serial. */
    maxConcurrent?: number;
    /** Maximum pending background writes before reporting QUEUE_FULL. */
    maxQueue?: number;
  };

export interface MentalModelsConfig
  extends OperationReliabilityConfig, CacheConfig {
  /** Stable mental-model IDs to fetch directly, or a resolver for each turn. */
  ids: string[] | ((turn: MemoryTurn) => string[]);
  /** Content excludes heavyweight provenance; full includes it. */
  detail?: HindsightMentalModelOptions["detail"];
}

export interface SessionsConfig extends OperationReliabilityConfig {
  /** Stream turns through Hindsight Sessions instead of the retain endpoint. */
  enabled: boolean;
  /** Allow Hindsight to return useful thoughts with append responses. */
  thoughts?: boolean;
  /** Save the conversation into its session document for memory extraction. */
  document?: boolean;
  dropSavedTurns?: boolean;
  indexToolOutput?: boolean;
  /** Retain settings forwarded when the session document is saved. */
  tags?: string[];
  context?: string;
  metadata?: Record<string, string>;
  observationScopes?: HindsightRetainOptions["observationScopes"];
}

export interface ReliabilityConfig {
  /** Default per-attempt timeout for automatic memory calls. */
  timeoutMs?: number;
  /** Default additional attempts for transient failures. */
  retries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  /** Maximum cached entries per automatic operation type. */
  cacheMaxEntries?: number;
}

export interface MemoryMetricEvent {
  phase: MemoryPhase;
  outcome: "success" | "error" | "cache_hit" | "stale" | "retry" | "queued";
  durationMs: number;
  attempt: number;
  cached: boolean;
  error?: unknown;
}

export interface MemoryMetrics {
  turns: number;
  recallAttempts: number;
  recallFailures: number;
  recallCacheHits: number;
  reflectAttempts: number;
  reflectFailures: number;
  retainAttempts: number;
  retainFailures: number;
  retainQueued: number;
  sessionAttempts: number;
  sessionFailures: number;
  retries: number;
  totalDurationMs: number;
}

export interface HindsightMemoryOptions {
  client: HindsightMemoryClient;
  /** Generated low-level client required only for sessions and operation polling. */
  apiClient?: Client;
  /** Full generated SDK surface; replaceable with a compatible implementation. */
  sdk?: HindsightSdk;
  /** A fixed bank or a resolver for per-user/per-session memory isolation. */
  bankId: BankIdResolver;
  recall?: RecallConfig;
  reflect?: ReflectConfig;
  retain?: RetainConfig;
  mentalModels?: MentalModelsConfig;
  sessions?: SessionsConfig;
  reliability?: ReliabilityConfig;
  /** Add user:<id> and session:<id> tags and strict matching automatically. */
  autoTags?: boolean;
  /** Automatic memory errors are reported here without failing the agent turn. */
  onError?: (error: unknown, phase: MemoryPhase, turn: MemoryTurn) => void;
  onMetric?: (event: MemoryMetricEvent) => void;
}

export interface MemoryThought {
  seq: number;
  number: number;
  text: string;
  source?: unknown;
}

export interface HindsightMemoryContext {
  bankId: string;
  memories: RecallResult[];
  reflection?: ReflectResponse;
  mentalModels: MentalModelResponse[];
  thoughts: MemoryThought[];
  operationIds: string[];
  /** Prompt-ready memory blocks, or an empty string when no context was found. */
  memoryContext: string;
  fromCache: boolean;
  timings: Partial<Record<MemoryPhase, number>>;
}

export type HindsightAgentHandler = (
  turn: MemoryTurn,
  context: HindsightMemoryContext,
) => string | Promise<string>;

export interface HindsightAgentRunner {
  (turn: MemoryTurn): Promise<string>;
  flush(): Promise<void>;
  close(): Promise<void>;
  clearCache(bankId?: string): void;
  getMetrics(): MemoryMetrics;
}

export interface OperationStatus {
  status: string;
  error_message?: string | null;
  result_metadata?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface WaitForOperationOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  includePayload?: boolean;
  signal?: AbortSignal;
}

export interface CreateHindsightClientsOptions extends HindsightClientOptions {
  apiClient?: Client;
  sdk?: HindsightSdk;
}

export interface HindsightClients {
  client: HindsightClient;
  apiClient: Client;
  sdk: HindsightSdk;
}

export type {
  Client,
  MentalModelResponse,
  RecallResponse,
  RecallResult,
  ReflectResponse,
  RetainResponse,
  VersionResponse,
};
