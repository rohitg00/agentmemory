import type { EXPORT_VERSIONS } from "./version.js";

export interface Session {
  id: string;
  project: string;
  cwd: string;
  startedAt: string;
  // Retrieval uses the latest start and directory. Summary coverage follows the original pair.
  firstStartedAt?: string;
  firstCwd?: string;
  // Project changes reset summary coverage but do not invalidate queued captures.
  captureSessionFingerprint?: string;
  // A fingerprint binds replay to one Claude projects root without storing its path.
  replayProfileId?: string;
  // For a moved transcript without an embedded ID, remember its new path fingerprint.
  replaySourceId?: string;
  updatedAt?: string;
  endedAt?: string;
  status: "active" | "completed" | "abandoned";
  observationCount: number;
  model?: string;
  tags?: string[];
  // What the session is about, for lists. titleAt is the time of the prompt it came from; without it, the agent named the session itself.
  title?: string;
  titleAt?: string;
  // When the agent sent that title in an event. Missing for a title from a prompt or from the start of the session.
  agentTitleAt?: string;
  // The files it edited, for a session whose prompts don't say what it is about.
  fallbackTitle?: string;
  firstPrompt?: string;
  // When that prompt was sent. Missing when nobody knows, and when the agent's title from the start of the session stands in for it.
  firstPromptAt?: string;
  // When an observation of this session was last forgotten. A summary from before can still tell what it said.
  forgottenAt?: string;
  summary?: string;
  commitShas?: string[];
  agentId?: string;
}

// Keep the original path and recovery identities in restorable state only.
export function publicSession(session: Session): Omit<Session, "firstCwd" | "replayProfileId" | "replaySourceId" | "captureSessionFingerprint"> {
  if (session.firstCwd === undefined && session.replayProfileId === undefined &&
      session.replaySourceId === undefined && session.captureSessionFingerprint === undefined) return session;
  const {
    firstCwd: _firstCwd, replayProfileId: _replayProfileId, replaySourceId: _replaySourceId,
    captureSessionFingerprint: _captureSessionFingerprint, ...visible
  } = session;
  return visible;
}

export interface ProjectSessionIndexEntry {
  id: string;
  startedAt: string;
  agentId?: string;
}

export interface CommitLink {
  sha: string;
  shortSha: string;
  branch?: string;
  repo?: string;
  message?: string;
  author?: string;
  authoredAt?: string;
  files?: string[];
  sessionIds: string[];
  linkedAt: string;
}

// Immutable write-time provenance: which trust boundary the content
// crossed, inherited by derived records.
export interface Origin {
  channel: "user" | "agent" | "tool" | "import" | "shared";
  detail?: string;
  capturedAt: string;
}

export function importOrigin(
  existing: Origin | undefined,
  capturedAt: string,
  detail?: string,
): Origin {
  if (existing) return existing;
  return { channel: "import", capturedAt, ...(detail ? { detail } : {}) };
}

export interface RawObservation {
  id: string;
  sessionId: string;
  timestamp: string;
  hookType: HookType;
  toolName?: string;
  fileCwd?: string | null;
  toolInput?: unknown;
  toolOutput?: unknown;
  userPrompt?: string;
  assistantResponse?: string;
  assistantResponseBytes?: number;
  raw: unknown;
  modality?: "text" | "image" | "mixed";
  imageData?: string;
  agentId?: string;
  // Hook execution identity is independent of the memory isolation scope above.
  executionAgentId?: string;
  executionAgentType?: string;
  origin?: Origin;
  eventId?: string;
  captureKey?: string;
  codexTurn?: { turnId: string; role: string; event: string };
}

export interface ObservationSource {
  hookType: HookType;
  originalBytes: number;
  truncated: boolean;
  executionAgentId?: string;
  executionAgentType?: string;
  toolName?: string;
  // Older captures kept the directory inside the optional tool source.
  fileCwd?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  userPrompt?: string;
  searchPrompt?: string;
  assistantResponse?: string;
  payload?: unknown;
}

export interface ObservationCompression {
  status: "pending" | "failed" | "complete";
  revision: string;
  attempts: number;
  lastAttemptAt?: string;
  error?: "dispatch_failed" | "compression_failed" | "compression_timeout" | "parse_failed" | "validation_failed" | "source_unavailable";
}

export interface CompressedObservation {
  id: string;
  sessionId: string;
  timestamp: string;
  type: ObservationType;
  memoryType?: Memory["type"];
  title: string;
  subtitle?: string;
  facts: string[];
  narrative: string;
  concepts: string[];
  files: string[];
  importance: number;
  confidence?: number;
  source?: ObservationSource;
  // Private file provenance. Null rules out falling back to a session directory.
  fileCwd?: string | null;
  turnText?: { bytes: number; sha256: string; count: number; gen?: string };
  imageRef?: string;
  imageData?: string;
  imageDescription?: string;
  modality?: "text" | "image" | "mixed";
  agentId?: string;
  origin?: Origin;
  captureKey?: string;
  // Session projects can change after the capture receipt is pruned.
  captureProject?: string;
  codexTurn?: { turnId: string; role: string; event: string; promptEventId?: string; verifiedPromptEventId?: string };
  compressedAt?: string;
  compression?: ObservationCompression;
}

export type ObservationType =
  | "file_read"
  | "file_write"
  | "file_edit"
  | "command_run"
  | "search"
  | "web_fetch"
  | "conversation"
  | "error"
  | "decision"
  | "discovery"
  | "subagent"
  | "notification"
  | "task"
  | "image"
  | "other";

export interface Memory {
  id: string;
  createdAt: string;
  updatedAt: string;
  type: "pattern" | "preference" | "architecture" | "bug" | "workflow" | "fact";
  title: string;
  content: string;
  concepts: string[];
  files: string[];
  sessionIds: string[];
  strength: number;
  version: number;
  recurrence?: number;
  parentId?: string;
  supersedes?: string[];
  relatedIds?: string[];
  sourceObservationIds?: string[];
  consolidationKeys?: Record<string, string>;
  isLatest: boolean;
  forgetAfter?: string;
  imageRef?: string;
  imageData?: string;
  agentId?: string;
  project?: string;
  origin?: Origin;
}

export interface EvictionGuard {
  sessionHash: string;
  observationsHash: string;
}

// A deferred operation refers to the original records. Never retain a second copy of a prompt.
export type MaintenanceTask =
  | { operation: "compress"; sessionId: string; observationId: string }
  | { operation: "summarize" | "graph"; sessionId: string; expectedRun: string; evictAfter?: EvictionGuard }
  | { operation: "skill"; sessionId: string; expectedRun: string }
  | { operation: "consolidate" | "crystallize" };

export type EnqueueMaintenance = (task: MaintenanceTask) => Promise<void>;

export interface MaintenanceJob {
  id: string;
  task: MaintenanceTask;
  state: "pending" | "running" | "failed" | "completed";
  createdAt: number;
  updatedAt: number;
  attempts: number;
  manual?: boolean;
  failedAt?: number;
  lastError?: string;
}

export interface SessionSummaryRepair {
  sessionId: string;
  token: string;
  dueAt: number;
  attempts: number;
  compressionCursor?: string;
  lastError?: "pending" | "no_provider" | "summary_failed" | "compression_pending" | "source_unavailable" | "recovery_failed";
}

export interface SessionSummary {
  sessionId: string;
  project: string;
  createdAt: string;
  title: string;
  narrative: string;
  keyDecisions: string[];
  filesModified: string[];
  concepts: string[];
  observationCount: number;
  coveredThrough?: string;
  coveredFingerprint?: string;
}

export type HookType =
  | "session_start"
  | "prompt_submit"
  | "pre_tool_use"
  | "post_tool_use"
  | "post_tool_failure"
  | "pre_compact"
  | "subagent_start"
  | "subagent_stop"
  | "notification"
  | "task_completed"
  | "stop"
  | "session_end";

export interface HookPayload {
  hookType: HookType;
  sessionId: string;
  project: string;
  cwd: string;
  timestamp: string;
  data: unknown;
  // Who made this observation. Without it, the session's agent is used.
  agentId?: string;
  eventId?: string;
  observationId?: string;
  captureKey?: string;
  captureAcceptedAt?: string;
  // Internal replay guard for a turn with a pre-upgrade address.
  captureOrigin?: {
    sessionId: string; project: string; prior: string; queuedAt: string;
    pin?: string; guarded?: true; contentKey?: string; mixedFinal?: string;
  };
  codexTurn?: { turnId: string; role: string; event: string };
}

export interface ProviderConfig {
  provider: ProviderType;
  model: string;
  maxTokens: number;
  /** Optional base URL override (e.g. for Anthropic-compatible APIs or local proxies) */
  baseURL?: string;
}

export type ProviderType = "agent-sdk" | "anthropic" | "gemini" | "openrouter" | "minimax" | "openai" | "noop";

export interface MemoryProvider {
  name: string;
  compress(systemPrompt: string, userPrompt: string): Promise<string>;
  summarize(systemPrompt: string, userPrompt: string): Promise<string>;
  describeImage?(imageData: string, mimeType: string, prompt: string): Promise<string>;
}

export interface AgentMemoryConfig {
  engineUrl: string;
  restPort: number;
  viewerPort: number;
  provider: ProviderConfig;
  tokenBudget: number;
  maxObservationsPerSession: number;
  compressionModel: string;
  dataDir: string;
}

export interface SearchResult {
  observation: CompressedObservation;
  score: number;
  sessionId: string;
  layer?: "memory" | "observation" | "lesson" | "insight";
}

export interface ContextBlock {
  type: "summary" | "observation" | "memory";
  content: string;
  tokens: number;
  recency: number;
  sourceIds?: string[];
}

export interface EvalResult {
  valid: boolean;
  errors: string[];
  qualityScore: number;
  latencyMs: number;
  functionId: string;
}

export interface FunctionMetrics {
  functionId: string;
  totalCalls: number;
  successCount: number;
  failureCount: number;
  avgLatencyMs: number;
  avgQualityScore: number;
  qualitySamples?: number;
  recent?: string;
  lastCallAt?: string;
}

export interface HealthSnapshot {
  connectionState: string;
  workers: Array<{
    id: string;
    name?: string | null;
    status: string;
    runtime?: string | null;
    isolation?: string | null;
  }>;
  memory: {
    heapUsed: number;
    heapTotal: number;
    heapLimit?: number;
    rss: number;
    external: number;
  };
  cpu: { userMicros: number; systemMicros: number; percent: number; cores?: number };
  eventLoopLagMs: number;
  uptimeSeconds: number;
  kvConnectivity?: { status: string; latencyMs?: number; error?: string };
  liveEvents?: { subscribers: number; eventsSent: number; dropped: number; lastEventAt: number | null };
  status: "healthy" | "degraded" | "critical";
  alerts: string[];
  notes?: string[];
}

export interface CircuitBreakerState {
  state: "closed" | "open" | "half-open";
  failures: number;
  lastFailureAt: number | null;
  openedAt: number | null;
}

export interface MemorySlot {
  label: string;
  content: string;
  sizeLimit: number;
  description: string;
  pinned: boolean;
  readOnly: boolean;
  scope: "project" | "global";
  createdAt: string;
  updatedAt: string;
}

export interface EmbeddingProvider {
  name: string;
  dimensions: number;
  embed(text: string): Promise<Float32Array>;
  embedBatch(texts: string[]): Promise<Float32Array[]>;
  embedImage?(src: string): Promise<Float32Array>;
}

export interface MemoryRelation {
  type: "supersedes" | "extends" | "derives" | "contradicts" | "related";
  sourceId: string;
  targetId: string;
  createdAt: string;
  confidence?: number;
}

export interface HybridSearchResult {
  observation: CompressedObservation;
  layer?: "memory" | "observation" | "lesson" | "insight";
  bm25Score: number;
  vectorScore: number;
  graphScore: number;
  combinedScore: number;
  sessionId: string;
  graphContext?: string;
  rerankScore?: number;
  rerankPosition?: number;
}

export interface CompactSearchResult {
  obsId: string;
  agentId?: string;
  sessionId: string;
  title: string;
  type: ObservationType;
  memoryType?: Memory["type"];
  score: number;
  timestamp: string;
  layer?: "memory" | "observation" | "lesson" | "insight";
}

export interface CompactLessonResult {
  lessonId: string;
  content: string;
  confidence: number;
  score: number;
  createdAt: string;
  project?: string;
  tags: string[];
}

export interface TimelineEntry {
  observation: CompressedObservation;
  sessionId: string;
  relativePosition: number;
}

export interface ProjectProfile {
  project: string;
  updatedAt: string;
  topConcepts: Array<{ concept: string; frequency: number }>;
  topFiles: Array<{ file: string; frequency: number }>;
  conventions: string[];
  commonErrors: string[];
  recentActivity: string[];
  sessionCount: number;
  totalObservations: number;
  summary?: string;
}

export interface ExportPagination {
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
}

export interface ExportCollectionPagination {
  offset: number;
  limit?: number;
  collections?: string[];
  totals: Record<string, number>;
  hasMore: boolean;
}

export interface ExportData {
  version: (typeof EXPORT_VERSIONS)[number];
  exportedAt: string;
  sessions: Session[];
  observations: Record<string, CompressedObservation[]>;
  turnTextData?: Record<string, Record<string, string>>;
  observationPagination?: Record<string, {
    offset: number; limit: number | null; returned: number; total: number; hasMore: boolean; nextOffset: number | null;
  }>;
  memories: Memory[];
  summaries: SessionSummary[];
  profiles?: ProjectProfile[];
  graphScope?: "project";
  graphProvenance?: "all";
  graphNodes?: (GraphNode & { globalGraph?: true })[];
  graphEdges?: (GraphEdge & { globalGraph?: true })[];
  semanticMemories?: SemanticMemory[];
  proceduralMemories?: ProceduralMemory[];
  actions?: Action[];
  actionEdges?: ActionEdge[];
  routines?: Routine[];
  signals?: Signal[];
  checkpoints?: Checkpoint[];
  sentinels?: Sentinel[];
  sketches?: Sketch[];
  crystals?: Crystal[];
  facets?: Facet[];
  lessons?: Lesson[];
  insights?: Insight[];
  accessLogs?: AccessLogExport[];
  pagination?: ExportPagination;
  collectionPagination?: ExportCollectionPagination;
}

export interface AccessLogExport {
  memoryId: string;
  count: number;
  lastAt: string;
  recent: number[];
}

export interface EmbeddingConfig {
  provider?: string;
  bm25Weight: number;
  vectorWeight: number;
}

export interface FallbackConfig {
  providers: ProviderType[];
}

export interface ClaudeBridgeConfig {
  enabled: boolean;
  projectPath: string;
  memoryFilePath: string;
  lineBudget: number;
}

export interface StandaloneConfig {
  dataDir: string;
  persistPath: string;
  agentType?: string;
}

export type GraphNodeType =
  | "file"
  | "function"
  | "concept"
  | "error"
  | "decision"
  | "pattern"
  | "library"
  | "person"
  | "project"
  | "preference"
  | "location"
  | "organization"
  | "event";

export interface GraphSourcePage { ids: string[]; next: string }
export interface GraphSourceRef { tree?: true; address: string; generation: string; total: number; pages: number; hash: string }
export interface GraphNode {
  /** Discovery time for additional evidence, independent of node revisions. */
  evidenceUpdatedAt?: string;
  sourceRef?: GraphSourceRef;
  project?: string;
  id: string;
  type: GraphNodeType;
  name: string;
  properties: Record<string, unknown>;
  sourceObservationIds: string[];
  createdAt: string;
  updatedAt?: string;
  aliases?: string[];
  stale?: boolean;
}

export type GraphEdgeType =
  | "uses"
  | "imports"
  | "modifies"
  | "causes"
  | "fixes"
  | "depends_on"
  | "related_to"
  | "works_at"
  | "prefers"
  | "blocked_by"
  | "caused_by"
  | "optimizes_for"
  | "rejected"
  | "avoids"
  | "located_in"
  | "succeeded_by";

export interface GraphEdge {
  updatedAt?: string;
  /** Discovery time for additional evidence, never used to order edge revisions. */
  evidenceUpdatedAt?: string;
  /** Revision of the closure decision, independent of later metadata updates. */
  closedAt?: string;
  /** Earliest validity limit observed while this relationship was open. */
  validityBound?: string;
  /** Original legacy ordering inputs if a bound or metadata merge changed them. */
  legacyClosureOrder?: { tvalidEnd?: string; createdAt?: string; updatedAt?: string };
  sourceRef?: GraphSourceRef;
  project?: string;
  id: string;
  type: GraphEdgeType;
  sourceNodeId: string;
  targetNodeId: string;
  weight: number;
  sourceObservationIds: string[];
  createdAt: string;
  tcommit?: string;
  tvalid?: string;
  tvalidEnd?: string;
  context?: EdgeContext;
  version?: number;
  supersededBy?: string;
  isLatest?: boolean;
  stale?: boolean;
}

export interface EdgeContext {
  reasoning?: string;
  sentiment?: string;
  alternatives?: string[];
  situationalFactors?: string[];
  confidence?: number;
}

export interface GraphQueryResult {
  sourceIds?: string[];
  sourceOwners?: Array<{ kind: "node" | "edge"; id: string }>;
  partial?: boolean;
  sourceCursor?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  depth: number;
  totalNodes?: number;
  totalEdges?: number;
  truncated?: boolean;
  // Echoes back the cap that produced this page so a paged client can
  // detect when the default was applied vs an explicit `limit`.
  limit?: number;
  offset?: number;
  fromSnapshot?: boolean;
  degrees?: Record<string, number>;
  warning?: string;
}

export interface GraphIndexMembership {
  ids: string[];
}

export interface GraphRetrievalIndexControl {
  schema: 2 | 3 | 4 | 5;
  buildId: string;
  status: "building" | "ready" | "paused";
  revision: number;
  nodes: number;
  edges: number;
  historyEdges: number;
  incompleteRecords: number;
  nodesByType: Record<string, number>;
  edgesByType: Record<string, number>;
  otherTypes: number;
  updatedAt: string;
  pending?: { kind: "node" | "edge" | "history"; id: string };
  batchPending?: boolean;
  snapshotStale?: boolean;
  error?: string;
}

export interface GraphRetrievalIndexRecord {
  row: (GraphNode | GraphEdge) & { indexIncomplete?: boolean } | null;
  postings?: string[];
  incomplete: boolean;
}

export interface GraphCascadeProgress {
  schema: 1;
  generation: string | null;
  sourceFingerprint: string;
  expectedRevision?: string;
  offset: number;
  reason: string;
  updatedAt: string;
  supersededMemoryId?: string;
}

export type { GraphIndexMigration, GraphIndexManifestPage } from "./state/graph-index-migration.js";

export interface GraphMutationWrite {
  scope: string;
  key: string;
  value: unknown;
}

export interface GraphMutationJournal {
  writes: GraphMutationWrite[];
  snapshot: GraphSnapshot;
}

export interface GraphCoverage {
  sessionId: string;
  // Keyed by observation id. `text` identifies the text that was extracted, so an
  // observation compressed later goes through extraction again.
  observations: Record<string, { text: string; llm: boolean; failures?: number; failedAt?: string }>;
  updatedAt: string;
}

export interface GraphSnapshot {
  version: 1;
  topNodes: GraphNode[];
  topEdges: GraphEdge[];
  // Synchronous degree lookup keyed by nodeId. Maintained alongside
  // topNodes so re-ranking after an edge write doesn't require an
  // async kv.get for every top-N entry inside the sort comparator.
  // Keys are limited to the top-N set; non-top nodes track their
  // degree in KV.graphNodeDegree only.
  topDegrees: Record<string, number>;
  // Set when the degrees leave out links from a node to itself, which are never
  // shown. Snapshots from earlier versions count such a link twice until a rebuild.
  selfLinksExcluded?: boolean;
  // A rebuild counted all live rows, including those missing from auxiliary indexes and the sample.
  countsFromCanonicalRows?: boolean;
  stats: {
    totalNodes: number;
    totalEdges: number;
    nodesByType: Record<string, number>;
    edgesByType: Record<string, number>;
  };
  updatedAt: string;
  dirty: boolean;
  resetAt?: string;
  sampleIncomplete?: boolean;
  pendingMutation?: GraphMutationJournal;
}

export type ConsolidationTier =
  | "working"
  | "episodic"
  | "semantic"
  | "procedural";

export interface SemanticMemory {
  id: string;
  fact: string;
  confidence: number;
  sourceSessionIds: string[];
  /** Summary versions counted by this fact while a batch can still replay. */
  summaryEvidence?: string[];
  sourceMemoryIds: string[];
  accessCount: number;
  lastAccessedAt: string;
  strength: number;
  createdAt: string;
  updatedAt: string;
  lastDecayedAt?: string;
}

export interface ProceduralMemory {
  id: string;
  project?: string;
  agentId?: string;
  name: string;
  steps: string[];
  triggerCondition: string;
  expectedOutcome?: string;
  frequency: number;
  patternEvidence?: {
    batches: string[];
    projects: {
      scope: string;
      digest: string;
      counts: [patterns: number, sessions: number, observations: number, frequency: number];
      complete: boolean;
    }[];
    sources: [string, number][];
    lineages?: string[];
  };
  sourceSessionIds: string[];
  sourceObservationIds?: string[];
  tags?: string[];
  concepts?: string[];
  strength: number;
  createdAt: string;
  updatedAt: string;
  lastDecayedAt?: string;
}

export interface JobCheckpoint {
  revision: number;
  step: number;
  worker: string;
  savedAt: number;
  progress: string;
  next: string;
  checks: Array<{ name: string; passed: boolean; evidence: string }>;
}

export interface WorkspaceJob {
  id: string;
  author: string;
  createdAt: string;
  fingerprint: string;
  content?: string;
  requirements: string[];
  revision: number;
  checkpoint?: JobCheckpoint;
  finalStep?: number;
  runAt: number;
  expiresAt: number;
  attempts: number;
  lease?: { worker: string; receipt: string; until: number };
  completedAt?: number;
  cancelledAt?: number;
}

export interface WorkspaceMessage {
  content: string;
  role: string;
  timestamp?: number;
}

export interface WorkspaceRecord {
  id: string;
  author: string;
  session: string;
  createdAt: string;
  fingerprint: string;
  messages: WorkspaceMessage[];
  summary?: string;
  supersedes?: string;
  forgottenAt?: string;
}

export interface TeamConfig {
  teamId: string;
  userId: string;
  mode: "shared" | "private";
}

export type AgentScopeMode = "shared" | "isolated";
export interface AgentScope {
  agentId: string;
  mode: AgentScopeMode;
}

export interface TeamSharedItem {
  id: string;
  sharedBy: string;
  sharedAt: string;
  type: "observation" | "memory" | "pattern";
  content: unknown;
  project: string;
  visibility: "shared" | "private";
}

export interface TeamProfile {
  teamId: string;
  members: string[];
  topConcepts: Array<{ concept: string; frequency: number }>;
  topFiles: Array<{ file: string; frequency: number }>;
  sharedPatterns: string[];
  totalSharedItems: number;
  updatedAt: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  operation:
    | "observe"
    | "compress"
    | "remember"
    | "forget"
    | "evolve"
    | "consolidate"
    | "share"
    | "delete"
    | "import"
    | "export"
    | "action_create"
    | "action_update"
    | "lease_acquire"
    | "lease_renew"
    | "lease_release"
    | "routine_run"
    | "signal_send"
    | "checkpoint_resolve"
    | "mesh_sync"
    | "relation_create"
    | "relation_update"
    | "sentinel_create"
    | "sentinel_trigger"
    | "sketch_create"
    | "sketch_promote"
    | "retention_score"
    | "sketch_discard"
    | "crystallize"
    | "diagnose"
    | "heal"
    | "index_persist"
    | "metrics_reset"
    | "maintenance_control"
    | "facet_tag"
    | "lesson_save"
    | "lesson_recall"
    | "lesson_strengthen"
    | "lesson_delete"
    | "obsidian_export"
    | "reflect"
    | "insight_search"
    | "skill_extract"
    | "core_add"
    | "core_remove"
    | "auto_page"
    | "vision_embed"
    | "slot_append"
    | "slot_replace"
    | "slot_create"
    | "slot_delete"
    | "slot_reflect"
    | "graph_compact"
    | "graph_index_migrate"
    | "audit_migrate"
    | "session_sweep";
  userId?: string;
  functionId: string;
  targetIds: string[];
  details: Record<string, unknown>;
  qualityScore?: number;
}

export interface AuditMonthIndex {
  months: string[];
}

export interface AuditMigrationState {
  status: "too-large" | "unreadable" | "copied" | "done";
  safeToListLegacy: boolean;
  legacySizeBytes?: number;
  migrated: number;
  purged: number;
  summaryWritten: boolean;
  checkedAt: string;
}

export interface AuditQueryResult {
  entries: AuditEntry[];
  legacyFrozen: boolean;
  legacyFrozenBytes?: number;
}

export interface GovernanceFilter {
  type?: string[];
  dateFrom?: string;
  dateTo?: string;
  project?: string;
  qualityBelow?: number;
}

export interface SnapshotMeta {
  id: string;
  commitHash: string;
  createdAt: string;
  message: string;
  stats: {
    sessions: number;
    observations: number;
    memories: number;
    graphNodes: number;
  };
}

export interface SnapshotDiff {
  fromCommit: string;
  toCommit: string;
  added: { memories: number; observations: number; graphNodes: number };
  removed: { memories: number; observations: number; graphNodes: number };
}

export interface Action {
  id: string;
  title: string;
  description: string;
  status: "pending" | "active" | "done" | "blocked" | "cancelled";
  priority: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  assignedTo?: string;
  project?: string;
  tags: string[];
  sourceObservationIds: string[];
  sourceMemoryIds: string[];
  result?: string;
  parentId?: string;
  metadata?: Record<string, unknown>;
  sketchId?: string;
  crystallizedInto?: string;
}

export type ActionEdgeType =
  | "requires"
  | "unlocks"
  | "spawned_by"
  | "gated_by"
  | "conflicts_with";

export interface ActionEdge {
  id: string;
  type: ActionEdgeType;
  sourceActionId: string;
  targetActionId: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface Lease {
  id: string;
  actionId: string;
  agentId: string;
  acquiredAt: string;
  expiresAt: string;
  renewedAt?: string;
  status: "active" | "expired" | "released";
  completionPending?: { result: string; releaseAuditAt?: string; actionAuditAt?: string };
}

export interface Routine {
  id: string;
  name: string;
  description: string;
  steps: RoutineStep[];
  createdAt: string;
  updatedAt: string;
  frozen: boolean;
  tags: string[];
  sourceProceduralIds: string[];
}

export interface RoutineStep {
  order: number;
  title: string;
  description: string;
  actionTemplate: Partial<Action>;
  dependsOn: number[];
}

export interface RoutineRun {
  id: string;
  routineId: string;
  status: "running" | "completed" | "failed" | "paused";
  startedAt: string;
  completedAt?: string;
  actionIds: string[];
  stepStatus: Record<number, "pending" | "active" | "done" | "failed">;
  initiatedBy: string;
}

export interface Signal {
  id: string;
  from: string;
  to?: string;
  threadId?: string;
  replyTo?: string;
  type: "info" | "request" | "response" | "alert" | "handoff";
  content: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  readAt?: string;
  expiresAt?: string;
}

export interface Checkpoint {
  id: string;
  name: string;
  description: string;
  status: "pending" | "passed" | "failed" | "expired";
  type: "ci" | "approval" | "deploy" | "external" | "timer";
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  result?: unknown;
  expiresAt?: string;
  linkedActionIds: string[];
  unblockingPending?: true;
  resolutionAuditPending?: true;
  expirationAuditPending?: "mem::checkpoint-resolve" | "mem::checkpoint-expire";
}

export interface Sketch {
  id: string;
  title: string;
  description: string;
  status: "active" | "promoted" | "discarded";
  actionIds: string[];
  project?: string;
  createdAt: string;
  expiresAt: string;
  promotedAt?: string;
  discardedAt?: string;
}

export interface Facet {
  id: string;
  targetId: string;
  targetType: "action" | "memory" | "observation";
  dimension: string;
  value: string;
  createdAt: string;
}

export interface Sentinel {
  id: string;
  name: string;
  type: "webhook" | "timer" | "threshold" | "pattern" | "approval" | "custom";
  status: "watching" | "triggered" | "cancelled" | "expired";
  config: Record<string, unknown>;
  result?: unknown;
  createdAt: string;
  triggeredAt?: string;
  expiresAt?: string;
  linkedActionIds: string[];
  unblockingPending?: true;
  triggerAuditPending?: {
    expiryId?: string;
    functionId: string;
    details: Record<string, unknown>;
  };
  escalatedAt?: string;
}

export interface Crystal {
  id: string;
  narrative: string;
  keyOutcomes: string[];
  filesAffected: string[];
  lessons: string[];
  sourceActionIds: string[];
  sessionId?: string;
  project?: string;
  createdAt: string;
}

export interface Lesson {
  id: string;
  content: string;
  context: string;
  confidence: number;
  reinforcements: number;
  source: "crystal" | "manual" | "consolidation";
  sourceIds: string[];
  project?: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  lastReinforcedAt?: string;
  lastDecayedAt?: string;
  decayRate: number;
  deleted?: boolean;
}

export interface Insight {
  id: string;
  title: string;
  content: string;
  confidence: number;
  reinforcements: number;
  sourceConceptCluster: string[];
  sourceMemoryIds: string[];
  sourceLessonIds: string[];
  sourceCrystalIds: string[];
  evidenceVersion?: 1;
  project?: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  lastReinforcedAt?: string;
  lastDecayedAt?: string;
  decayRate: number;
  deleted?: boolean;
}

// Which summaries semantic consolidation has read: a digest, or a retry mark, per session.
export interface SemanticProgress {
  marks: Record<string, string>;
  retryTurn: boolean;
}

export interface ReflectedCluster {
  id: string;
  project: string | null;
  concepts: string[];
  evidence: string;
  reflectedAt: string;
}

export interface DiagnosticCheck {
  name: string;
  category: string;
  status: "pass" | "warn" | "fail";
  message: string;
  fixable: boolean;
}

export interface MeshPeer {
  id: string;
  url: string;
  name: string;
  lastSyncAt?: string;
  status: "connected" | "disconnected" | "syncing" | "error";
  sharedScopes: string[];
  syncFilter?: { project?: string };
}


export interface EnrichedChunk {
  id: string;
  originalObsId: string;
  sessionId: string;
  content: string;
  resolvedEntities: Record<string, string>;
  preferences: string[];
  contextBridges: string[];
  windowStart: number;
  windowEnd: number;
  createdAt: string;
}

export interface LatentEmbedding {
  obsId: string;
  contentEmbedding: string;
  latentEmbedding: string;
  sessionId: string;
}

export interface QueryExpansion {
  original: string;
  reformulations: string[];
  temporalConcretizations: string[];
  entityExtractions: string[];
}

export interface TripleStreamResult {
  observation: CompressedObservation;
  vectorScore: number;
  bm25Score: number;
  graphScore: number;
  combinedScore: number;
  sessionId: string;
  graphContext?: string;
}

export interface TemporalQuery {
  entityName: string;
  asOf?: string;
  from?: string;
  to?: string;
  includeHistory?: boolean;
}

export interface TemporalState {
  entity: GraphNode;
  currentEdges: GraphEdge[];
  historicalEdges: GraphEdge[];
  timeline: Array<{
    edge: GraphEdge;
    validFrom: string;
    validTo?: string;
    context?: EdgeContext;
  }>;
}

export interface RetentionScore {
  memoryId: string;
  source?: "episodic" | "semantic";
  score: number;
  salience: number;
  temporalDecay: number;
  reinforcementBoost: number;
  lastAccessed: string;
  accessCount: number;
}

export interface DecayConfig {
  lambda: number;
  sigma: number;
  tierThresholds: {
    hot: number;
    warm: number;
    cold: number;
  };
}

/**
 * KV.state scope — long-lived system counters + flags keyed by string.
 * Keep keys/types in sync with the state-scope callers (e.g.,
 * disk-size-manager) so TypeScript enforces consistent value shapes
 * instead of every caller using ad-hoc `<number>` generics.
 */
export interface StateScope {
  "system:currentDiskSize": number;
}

export type StateScopeKey = keyof StateScope;
