import type {
  AuditEntry,
  CompressedObservation,
  ExportData,
  Lesson,
  Memory,
  MemoryRelation,
  ObservationType,
  Origin,
  Session,
  SessionSummary,
} from "../types.js";
import { KV, fingerprintId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { scrubRecord } from "./privacy.js";
import { queryAudit } from "./audit.js";
import { VERSION } from "../version.js";

export const PORTABLE_FORMAT = "portable-agent-memory";
export const PORTABLE_VERSION = "0.1";
export const PORTABLE_PRODUCER = "agentmemory";
export const PORTABLE_INCLUDE_KINDS = ["sessions", "observations"] as const;
export const MAX_PORTABLE_RECORDS = 600_000;

const VENDOR = "x-agentmemory";
const OMITTED_FIELDS = ["memory.imageData", "observation.imageData", "observation.source"];
const MEMORY_CATEGORIES: ReadonlySet<string> = new Set([
  "pattern", "preference", "architecture", "bug", "workflow", "fact",
]);
const RELATION_TYPES: ReadonlySet<string> = new Set([
  "supersedes", "extends", "derives", "contradicts", "related",
]);
const OBSERVATION_TYPES: ReadonlySet<string> = new Set([
  "file_read", "file_write", "file_edit", "command_run", "search", "web_fetch",
  "conversation", "error", "decision", "discovery", "subagent", "notification",
  "task", "image", "other",
]);
const ID_PREFIX: Record<PortableKind, string> = {
  memory: "mem",
  lesson: "lsn",
  observation: "obs",
  session: "ses",
  relation: "rel",
};

export type PortableKind = "memory" | "lesson" | "observation" | "session" | "relation";
export type PortableInclude = (typeof PORTABLE_INCLUDE_KINDS)[number];
type VendorFields = Record<string, unknown>;

export interface PortableProvenance {
  agent?: string;
  sessionId?: string;
  sessionIds?: string[];
  tool?: string;
  producerId?: string;
  channel?: Origin["channel"];
  project?: string;
}

export interface PortableRecord {
  id: string;
  kind: PortableKind;
  createdAt: string;
  updatedAt?: string;
  deletedAt?: string;
  endedAt?: string;
  title?: string;
  text?: string;
  category?: string;
  provenance?: PortableProvenance;
  files?: string[];
  tags?: string[];
  confidence?: number;
  supersedes?: string[];
  from?: string;
  to?: string;
  relationType?: string;
  [VENDOR]?: VendorFields;
}

export interface PortableRedaction {
  secrets: "stripped";
  method: string;
  recordsChanged: number;
  omittedKinds: PortableInclude[];
  omittedFields: string[];
}

export interface PortableDocument {
  format: typeof PORTABLE_FORMAT;
  version: string;
  exportedAt: string;
  producer: { name: string; version?: string };
  scope?: { project?: string; agent?: string };
  redaction?: PortableRedaction;
  records: PortableRecord[];
  [VENDOR]?: VendorFields;
}

export interface PortableTombstone {
  id: string;
  kind: "memory" | "lesson";
  deletedAt: string;
}

export interface PortableSource {
  memories: Memory[];
  lessons?: Lesson[];
  relations?: MemoryRelation[];
  sessions?: Session[];
  summaries?: SessionSummary[];
  observations?: Record<string, CompressedObservation[]>;
  tombstones?: PortableTombstone[];
  include: ReadonlySet<PortableInclude>;
  exportedAt?: string;
  paging?: VendorFields;
}

function compact<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => {
      if (item === undefined || item === null) return false;
      if (Array.isArray(item)) return item.length > 0;
      if (typeof item === "object") return Object.keys(item).length > 0;
      return true;
    }),
  ) as T;
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function relationKey(relation: Pick<MemoryRelation, "sourceId" | "targetId" | "type">): string {
  return `${relation.sourceId}:${relation.targetId}:${relation.type}`;
}

function memoryRecord(memory: Memory): PortableRecord {
  const {
    id, createdAt, updatedAt, type, title, content, concepts, files, sessionIds,
    strength, supersedes, agentId, project, imageData: _imageData, ...rest
  } = memory;
  return compact({
    id,
    kind: "memory" as const,
    createdAt,
    updatedAt,
    title,
    text: content,
    category: type,
    provenance: compact({
      agent: agentId,
      sessionIds,
      producerId: id,
      channel: memory.origin?.channel,
      project,
    }),
    files,
    tags: concepts,
    confidence: Number.isFinite(strength) ? clamp01(strength / 10) : undefined,
    supersedes,
    [VENDOR]: withoutUndefined({ ...rest, strength }),
  });
}

function lessonRecord(lesson: Lesson): PortableRecord {
  const { id, content, confidence, project, tags, createdAt, updatedAt, deleted: _deleted, ...rest } = lesson;
  return compact({
    id,
    kind: "lesson" as const,
    createdAt,
    updatedAt,
    text: content,
    provenance: compact({ producerId: id, tool: lesson.source, project }),
    tags,
    confidence: Number.isFinite(confidence) ? clamp01(confidence) : undefined,
    [VENDOR]: withoutUndefined(rest),
  });
}

function relationRecord(relation: MemoryRelation): PortableRecord {
  return compact({
    id: relationKey(relation),
    kind: "relation" as const,
    createdAt: relation.createdAt,
    from: relation.sourceId,
    to: relation.targetId,
    relationType: relation.type,
    confidence: relation.confidence,
  });
}

function sessionRecord(session: Session, summary: SessionSummary | undefined): PortableRecord {
  const { id, project, startedAt, updatedAt, endedAt, tags, agentId, ...rest } = session;
  const summaryRest = summary
    ? (({ sessionId: _sessionId, project: _project, ...other }) => other)(summary)
    : undefined;
  return compact({
    id,
    kind: "session" as const,
    createdAt: startedAt,
    updatedAt,
    endedAt,
    title: summary?.title,
    text: summary?.narrative ?? session.summary,
    provenance: compact({ agent: agentId, producerId: id, project }),
    files: summary?.filesModified,
    tags,
    [VENDOR]: withoutUndefined({ ...rest, sessionSummary: summaryRest }),
  });
}

function observationRecord(observation: CompressedObservation): PortableRecord {
  const {
    id, sessionId, timestamp, type, title, narrative, concepts, files, confidence,
    agentId, source, imageData: _imageData, ...rest
  } = observation;
  return compact({
    id,
    kind: "observation" as const,
    createdAt: timestamp,
    title,
    text: narrative,
    category: type,
    provenance: compact({
      agent: agentId,
      sessionId,
      tool: source?.toolName,
      producerId: id,
      channel: observation.origin?.channel,
    }),
    files,
    tags: concepts,
    confidence: typeof confidence === "number" ? clamp01(confidence) : undefined,
    [VENDOR]: withoutUndefined(rest),
  });
}

function tombstoneRecord(tombstone: PortableTombstone): PortableRecord {
  return {
    id: tombstone.id,
    kind: tombstone.kind,
    createdAt: tombstone.deletedAt,
    deletedAt: tombstone.deletedAt,
  };
}

export function toPortableDocument(source: PortableSource): PortableDocument {
  const records: PortableRecord[] = [
    ...source.memories.map(memoryRecord),
    ...(source.lessons ?? []).map(lessonRecord),
    ...(source.relations ?? []).map(relationRecord),
  ];
  if (source.include.has("sessions")) {
    const summaries = new Map((source.summaries ?? []).map((summary) => [summary.sessionId, summary]));
    records.push(...(source.sessions ?? []).map((session) => sessionRecord(session, summaries.get(session.id))));
  }
  if (source.include.has("observations")) {
    for (const rows of Object.values(source.observations ?? {})) {
      records.push(...rows.map(observationRecord));
    }
  }
  records.push(...(source.tombstones ?? []).map(tombstoneRecord));

  let recordsChanged = 0;
  const scrubbed = records.map((record) => {
    const clean = scrubRecord(record, { scrubKeys: true });
    if (JSON.stringify(clean) !== JSON.stringify(record)) recordsChanged++;
    return clean;
  });

  return {
    format: PORTABLE_FORMAT,
    version: PORTABLE_VERSION,
    exportedAt: source.exportedAt ?? new Date().toISOString(),
    producer: { name: PORTABLE_PRODUCER, version: VERSION },
    redaction: {
      secrets: "stripped",
      method: "agentmemory stripPrivateData (src/functions/privacy.ts)",
      recordsChanged,
      omittedKinds: PORTABLE_INCLUDE_KINDS.filter((kind) => !source.include.has(kind)),
      omittedFields: OMITTED_FIELDS,
    },
    ...(source.paging ? { [VENDOR]: source.paging } : {}),
    records: scrubbed,
  };
}

export function isPortableDocument(value: unknown): value is PortableDocument {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { format?: unknown }).format === PORTABLE_FORMAT
  );
}

function tombstonesFromAuditEntry(entry: AuditEntry): Array<{ kind: PortableTombstone["kind"]; id: string }> {
  const ids = Array.isArray(entry.targetIds) ? entry.targetIds : [];
  const memories = (list: string[]) => list.map((id) => ({ kind: "memory" as const, id }));
  switch (entry.functionId) {
    case "mem::governance-delete":
    case "mem::governance-bulk":
      return memories(ids);
    case "mem::forget": {
      const count = Number(entry.details?.["memoriesDeleted"]);
      return Number.isInteger(count) && count > 0 ? memories(ids.slice(0, count)) : [];
    }
    case "mem::auto-forget":
      return entry.operation === "delete" && entry.details?.["resource"] === "memory" ? memories(ids) : [];
    case "mem::lesson-delete":
      return entry.operation === "lesson_delete" ? ids.map((id) => ({ kind: "lesson" as const, id })) : [];
    case "mem::import": {
      const kind = entry.details?.["resource"];
      return entry.operation === "forget" && (kind === "memory" || kind === "lesson")
        ? ids.map((id) => ({ kind, id }))
        : [];
    }
    default:
      return [];
  }
}

export async function auditTombstones(kv: StateKV): Promise<PortableTombstone[]> {
  const { entries } = await queryAudit(kv, { limit: Number.MAX_SAFE_INTEGER });
  const latest = new Map<string, PortableTombstone>();
  for (const entry of entries) {
    if (entry.operation !== "delete" && entry.operation !== "forget" && entry.operation !== "lesson_delete") continue;
    for (const { kind, id } of tombstonesFromAuditEntry(entry)) {
      if (typeof id !== "string" || id.length === 0) continue;
      const key = `${kind}:${id}`;
      const seen = latest.get(key);
      if (!seen || seen.deletedAt < entry.timestamp) latest.set(key, { id, kind, deletedAt: entry.timestamp });
    }
  }
  return [...latest.values()];
}

export async function forgottenTombstones(kv: StateKV): Promise<PortableTombstone[]> {
  const candidates = await auditTombstones(kv);
  const present = await Promise.all(
    candidates.map((tombstone) => kv.get(tombstone.kind === "memory" ? KV.memories : KV.lessons, tombstone.id)),
  );
  return candidates.filter((_, index) => !present[index]);
}

export interface PortableImportPlan {
  exportData: ExportData;
  relations: Array<{ key: string; relation: MemoryRelation }>;
  tombstones: Array<{ kind: "memory" | "lesson"; id: string }>;
  skipped: {
    unknownKind: number;
    invalid: number;
    tombstoned: number;
    orphanObservations: number;
    unsupportedTombstones: number;
  };
}

export type PortableParseResult =
  | { success: true; plan: PortableImportPlan }
  | { success: false; error: string };

function vendorFields(record: Record<string, unknown>): VendorFields {
  const value = record[VENDOR];
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as VendorFields;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function strengthFrom(confidence: number | undefined, vendorStrength: unknown): number {
  const stored = typeof vendorStrength === "number" && Number.isFinite(vendorStrength) ? vendorStrength : undefined;
  if (confidence === undefined) return stored ?? 7;
  if (stored !== undefined && clamp01(stored / 10) === confidence) return stored;
  return Math.round(confidence * 1000) / 100;
}

function sessionSummaryFrom(value: unknown, sessionId: string, project: string): SessionSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const keyDecisions = stringList(raw.keyDecisions);
  const filesModified = stringList(raw.filesModified);
  const concepts = stringList(raw.concepts);
  if (
    typeof raw.title !== "string" ||
    typeof raw.narrative !== "string" ||
    typeof raw.createdAt !== "string" ||
    typeof raw.observationCount !== "number" ||
    !keyDecisions || !filesModified || !concepts
  ) {
    return null;
  }
  return {
    ...(raw as Partial<SessionSummary>),
    sessionId,
    project,
    createdAt: raw.createdAt,
    title: raw.title,
    narrative: raw.narrative,
    keyDecisions,
    filesModified,
    concepts,
    observationCount: raw.observationCount,
  };
}

function titleFrom(text: string): string {
  return Array.from(text).slice(0, 80).join("");
}

export function planPortableImport(
  doc: PortableDocument,
  localTombstones: ReadonlySet<string>,
): PortableParseResult {
  const version = typeof doc.version === "string" ? /^(\d+)\.(\d+)$/.exec(doc.version) : null;
  if (!version) {
    return { success: false, error: "portable-agent-memory version must look like MAJOR.MINOR" };
  }
  if (version[1] !== PORTABLE_VERSION.split(".")[0]) {
    return { success: false, error: `Unsupported portable-agent-memory major version: ${doc.version}` };
  }
  const producerName = optionalString(doc.producer?.name);
  if (!producerName) {
    return { success: false, error: "portable-agent-memory producer.name is required" };
  }
  if (!Array.isArray(doc.records)) {
    return { success: false, error: "portable-agent-memory records must be an array" };
  }
  if (doc.records.length > MAX_PORTABLE_RECORDS) {
    return { success: false, error: `Too many records (max ${MAX_PORTABLE_RECORDS})` };
  }

  const ownIds = producerName === PORTABLE_PRODUCER;
  const localId = (kind: PortableKind, id: string): string =>
    ownIds ? id : fingerprintId(ID_PREFIX[kind], JSON.stringify([producerName, id]));
  const scopeProject = optionalString(doc.scope?.project);
  const skipped = { unknownKind: 0, invalid: 0, tombstoned: 0, orphanObservations: 0, unsupportedTombstones: 0 };

  const valid: Array<{ kind: PortableKind; id: string; record: PortableRecord & Record<string, unknown> }> = [];
  const docTombstones = new Set<string>();
  const tombstones: PortableImportPlan["tombstones"] = [];
  for (const raw of doc.records as unknown[]) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { skipped.invalid++; continue; }
    const record = raw as PortableRecord & Record<string, unknown>;
    if (typeof record.kind !== "string" || !Object.hasOwn(ID_PREFIX, record.kind)) { skipped.unknownKind++; continue; }
    if (!optionalString(record.id) || !optionalString(record.createdAt)) { skipped.invalid++; continue; }
    const id = localId(record.kind, record.id);
    if (optionalString(record.deletedAt)) {
      docTombstones.add(`${record.kind}:${id}`);
      if (record.kind === "memory" || record.kind === "lesson") tombstones.push({ kind: record.kind, id });
      else skipped.unsupportedTombstones++;
      continue;
    }
    valid.push({ kind: record.kind, id, record });
  }

  const exportData: ExportData = {
    version: VERSION,
    exportedAt: optionalString(doc.exportedAt) ?? new Date().toISOString(),
    sessions: [],
    observations: {},
    memories: [],
    summaries: [],
    lessons: [],
  };
  const relations: PortableImportPlan["relations"] = [];

  for (const { kind, id, record } of valid) {
    const key = `${kind}:${id}`;
    if (docTombstones.has(key) || localTombstones.has(key)) { skipped.tombstoned++; continue; }
    const vendor = vendorFields(record);
    const provenance: PortableProvenance =
      record.provenance && typeof record.provenance === "object" ? record.provenance : {};
    const text = typeof record.text === "string" ? record.text : undefined;
    const createdAt = record.createdAt;
    const updatedAt = optionalString(record.updatedAt) ?? createdAt;
    const tags = stringList(record.tags);
    const files = stringList(record.files);
    const confidence = typeof record.confidence === "number" && Number.isFinite(record.confidence)
      ? clamp01(record.confidence)
      : undefined;
    const project = optionalString(provenance.project) ?? scopeProject;
    const agent = optionalString(provenance.agent);
    const origin = (vendor.origin as Origin | undefined) ?? {
      channel: "import" as const,
      capturedAt: createdAt,
      detail: `${PORTABLE_FORMAT}:${producerName}`,
    };

    if (kind === "memory") {
      if (text === undefined) { skipped.invalid++; continue; }
      const sessionIds = stringList(provenance.sessionIds)
        ?? (optionalString(provenance.sessionId) ? [provenance.sessionId as string] : []);
      const category = typeof record.category === "string" && MEMORY_CATEGORIES.has(record.category)
        ? (record.category as Memory["type"])
        : "fact";
      exportData.memories.push(withoutUndefined({
        ...vendor,
        id,
        createdAt,
        updatedAt,
        type: category,
        title: optionalString(record.title) ?? titleFrom(text),
        content: text,
        concepts: tags ?? [],
        files: files ?? [],
        sessionIds: sessionIds.map((sessionId) => localId("session", sessionId)),
        strength: strengthFrom(confidence, vendor.strength),
        version: typeof vendor.version === "number" ? vendor.version : 1,
        isLatest: typeof vendor.isLatest === "boolean" ? vendor.isLatest : true,
        supersedes: stringList(record.supersedes)?.map((target) => localId("memory", target)),
        agentId: agent,
        project,
        origin,
      }) as Memory);
    } else if (kind === "lesson") {
      if (text === undefined) { skipped.invalid++; continue; }
      const { deleted: _deleted, ...lessonVendor } = vendor;
      exportData.lessons!.push(withoutUndefined({
        ...lessonVendor,
        id,
        content: text,
        context: typeof vendor.context === "string" ? vendor.context : "",
        confidence: confidence ?? 0.5,
        reinforcements: typeof vendor.reinforcements === "number" ? vendor.reinforcements : 0,
        source: vendor.source === "crystal" || vendor.source === "consolidation" ? vendor.source : "manual",
        sourceIds: stringList(vendor.sourceIds) ?? [],
        project,
        tags: tags ?? [],
        createdAt,
        updatedAt,
        decayRate: typeof vendor.decayRate === "number" ? vendor.decayRate : 0.05,
      }) as Lesson);
    } else if (kind === "relation") {
      const from = optionalString(record.from);
      const to = optionalString(record.to);
      const relationType = optionalString(record.relationType);
      if (!from || !to || !relationType) { skipped.invalid++; continue; }
      const relation: MemoryRelation = withoutUndefined({
        type: (RELATION_TYPES.has(relationType) ? relationType : "related") as MemoryRelation["type"],
        sourceId: localId("memory", from),
        targetId: localId("memory", to),
        createdAt,
        confidence,
      });
      relations.push({ key: relationKey(relation), relation });
    } else if (kind === "session") {
      const { sessionSummary, ...sessionVendor } = vendor;
      const validSummary = sessionSummaryFrom(
        sessionSummary && typeof sessionSummary === "object"
          ? {
              ...sessionSummary,
              ...(optionalString(record.title) ? { title: record.title } : {}),
              ...(text !== undefined ? { narrative: text } : {}),
              ...(files ? { filesModified: files } : {}),
            }
          : undefined,
        id,
        project ?? "imported",
      );
      exportData.sessions.push(withoutUndefined({
        ...sessionVendor,
        id,
        project: project ?? "imported",
        cwd: typeof sessionVendor.cwd === "string" ? sessionVendor.cwd : "",
        startedAt: createdAt,
        updatedAt: optionalString(record.updatedAt),
        endedAt: optionalString(record.endedAt),
        status: sessionVendor.status === "active" || sessionVendor.status === "abandoned"
          ? sessionVendor.status
          : "completed",
        observationCount: typeof sessionVendor.observationCount === "number" ? sessionVendor.observationCount : 0,
        tags,
        agentId: agent,
        summary: validSummary
          ? optionalString(sessionVendor.summary)
          : text ?? optionalString(sessionVendor.summary),
      }) as Session);
      if (validSummary) exportData.summaries.push(validSummary);
    } else {
      const sessionId = optionalString(provenance.sessionId);
      if (!sessionId || text === undefined) { skipped.orphanObservations++; continue; }
      const sessionKey = localId("session", sessionId);
      const category = typeof record.category === "string" && OBSERVATION_TYPES.has(record.category)
        ? (record.category as ObservationType)
        : "other";
      (exportData.observations[sessionKey] ??= []).push(withoutUndefined({
        ...vendor,
        id,
        sessionId: sessionKey,
        timestamp: createdAt,
        type: category,
        title: optionalString(record.title) ?? titleFrom(text),
        facts: stringList(vendor.facts) ?? [],
        narrative: text,
        concepts: tags ?? [],
        files: files ?? [],
        importance: typeof vendor.importance === "number" ? vendor.importance : 5,
        confidence,
        agentId: agent,
        origin,
      }) as CompressedObservation);
    }
  }

  return { success: true, plan: { exportData, relations, tombstones, skipped } };
}
