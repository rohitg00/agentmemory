#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { parse, resolve } from "node:path";
import { InMemoryKV, type DeferredMutation } from "./in-memory-kv.js";
import { createStdioTransport, JsonRpcError } from "./transport.js";
import { handleSkillRequest, listSkillResources, skillCapabilities } from "./skills.js";
import { installCrashHandlers } from "./crash-log.js";
import { getAllTools } from "./tools-registry.js";
import { getAgentId, getStandalonePersistPath, isAgentScopeIsolated, loadAgentScope } from "../config.js";
import { isSearchLayer, type SearchLayer } from "../state/search-layer.js";
import { memoryToObservation } from "../state/memory-utils.js";
import { buildRecallResponse, MAX_RECALL_LIMIT } from "../functions/recall-response.js";
import { buildEvidenceResponse, EVIDENCE_BUDGET_ERROR, invalidEvidenceBudget } from "../functions/recall-evidence.js";
import { parseSearchExpansionIds, type SearchExpansionId } from "./search-arguments.js";
import { parseSessionArguments } from "./session-arguments.js";
import { normalizeRememberFields, normalizeStringList, rememberFieldsError, ttlExpiry } from "./remember-arguments.js";
import { pageAfterCursor, sortByKeyDesc } from "../state/list-query.js";
import type { AuditEntry, Memory, SearchResult, Session } from "../types.js";
import { VERSION } from "../version.js";
import { workspaceArguments } from "./workspace-tools.js";
import { InsecureSecretTransportError, secretTransportAllowed } from "../secret-store.js";
import { generateId } from "../state/schema.js";
import { notifyAuditRecorded, prepareAuditEntry, queryAudit, recordPreparedAudit, replayRecordedAuditSync } from "../functions/audit.js";
import { resolveProject } from "../hooks/_project.js";
import {
  resolveHandle,
  invalidateHandle,
  isProxyRequired,
  McpEndpointError,
  ProxyCallError,
  type Handle,
  type ProxyHandle,
} from "./rest-proxy.js";

const IMPLEMENTED_TOOLS = new Set([
  "memory_save",
  "memory_recall",
  "memory_smart_search",
  "memory_sessions",
  "memory_export",
  "memory_audit",
  "memory_governance_delete",
]);

const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const supportedVersions = [MODERN_VERSION, ...LEGACY_VERSIONS];

const SERVER_INFO = {
  name: "agentmemory",
  version: VERSION,
};

const workspaceMode = process.env.AGENTMEMORY_WORKSPACE_TOKEN !== undefined;
const kv = new InMemoryKV(workspaceMode ? undefined : getStandalonePersistPath());
let modeAnnounced = false;

function announceMode(handle: Handle): void {
  if (modeAnnounced) return;
  modeAnnounced = true;
  if (handle.mode === "proxy") {
    process.stderr.write(
      `[@agentmemory/mcp] proxying to agentmemory server at ${handle.baseUrl}\n`,
    );
  } else {
    const fullToolCount = getAllTools().length;
    process.stderr.write(
      `[@agentmemory/mcp] no server reachable at ${handle.baseUrl}; running reduced LOCAL FALLBACK with ${IMPLEMENTED_TOOLS.size} of ${fullToolCount} tools. Start 'npx -y @agentmemory/agentmemory@latest' and point AGENTMEMORY_URL at it to use the server's enabled tools.\n`,
    );
  }
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
function parseLimit(raw: unknown, fallback = DEFAULT_LIMIT, max = MAX_LIMIT): number {
  if (typeof raw !== "number" && typeof raw !== "string") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(n), max));
}

function textResponse(payload: unknown, pretty = false): {
  content: Array<{ type: string; text: string }>;
} {
  return {
    content: [
      { type: "text", text: JSON.stringify(payload, null, pretty ? 2 : 0) },
    ],
  };
}

function isConfigurationError(error: unknown): boolean {
  return error instanceof McpEndpointError || error instanceof InsecureSecretTransportError ||
    (error instanceof ProxyCallError && (error.status === 401 || error.status === 403));
}

interface Validated {
  tool: string;
  content?: string;
  type?: string;
  concepts?: string[];
  files?: string[];
  ttlDays?: number;
  sourceObservationIds?: string[];
  project?: string;
  agentId?: string;
  query?: string;
  limit?: number;
  format?: "full" | "compact" | "narrative" | "evidence";
  tokenBudget?: number;
  targetLayer?: SearchLayer;
  cwd?: string;
  expandIds?: SearchExpansionId[];
  sessionId?: string;
  source?: string;
  includeLessons?: boolean;
  memoryIds?: string[];
  reason?: string;
  exportQuery?: string;
  sessionQuery?: Record<string, string>;
}

function physicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// Hosts that start the bridge in the agent's workspace opt in. Elsewhere the
// working folder says nothing about the project, so the home folder and the
// filesystem root never name one.
function workingFolderProject(): string | undefined {
  if (process.env["AGENTMEMORY_PROJECT_FROM_CWD"] !== "1") return undefined;
  const cwd = physicalPath(process.cwd());
  if (cwd === physicalPath(homedir()) || cwd === parse(cwd).root) return undefined;
  return resolveProject(cwd);
}

function validate(toolName: string, args: Record<string, unknown>): Validated {
  if (!IMPLEMENTED_TOOLS.has(toolName)) {
    throw new Error(`Unknown tool: ${toolName}`);
  }
  const v: Validated = { tool: toolName };
  switch (toolName) {
    case "memory_save": {
      const content = args["content"];
      if (typeof content !== "string" || !content.trim()) {
        throw new Error("content is required");
      }
      v.content = content;
      v.type = (args["type"] as string) || "fact";
      const fieldError = rememberFieldsError(args);
      if (fieldError) throw new Error(fieldError);
      Object.assign(v, normalizeRememberFields(args));
      // The tool schema exposes project (and now agentId); dropping them
      // here silently broke project/agent scoping through the stdio
      // package specifically.
      if (typeof args["project"] === "string" && args["project"].trim()) {
        v.project = args["project"].trim();
      } else {
        v.project = workingFolderProject();
      }
      if (typeof args["agentId"] === "string" && args["agentId"].trim()) {
        v.agentId = args["agentId"].trim();
      }
      return v;
    }
    case "memory_recall":
    case "memory_smart_search": {
      if (args.targetLayer !== undefined && !isSearchLayer(args.targetLayer)) {
        throw new Error("targetLayer must be one of: all, memory, observation");
      }
      v.targetLayer = args.targetLayer ?? "all";
      for (const field of ["project", "cwd", "agentId", "sessionId", "source"] as const) {
        if (args[field] !== undefined && typeof args[field] !== "string") {
          throw new Error(`${field} must be a string`);
        }
        if (typeof args[field] === "string" && args[field].trim()) v[field] = args[field].trim();
      }
      if (toolName === "memory_smart_search") {
        v.expandIds = parseSearchExpansionIds(args.expandIds);
        if (typeof args.includeLessons === "boolean") v.includeLessons = args.includeLessons;
      }
      const query = args["query"];
      if (typeof query !== "string" || !query.trim()) {
        if (!v.expandIds?.length) throw new Error("query is required unless expandIds is provided");
      } else {
        v.query = query.trim();
      }
      // Keep the requested size through to the server so it can report the cap.
      v.limit = parseLimit(args["limit"], DEFAULT_LIMIT, toolName === "memory_recall" ? Number.MAX_SAFE_INTEGER : MAX_LIMIT);
      if (toolName === "memory_recall") {
        const format = typeof args.format === "string" ? args.format.trim().toLowerCase() : args.format ?? "full";
        if (format !== "full" && format !== "compact" && format !== "narrative" && format !== "evidence") {
          throw new Error("format must be one of: full, compact, narrative, evidence");
        }
        v.format = format;
        if (args.token_budget !== undefined) {
          const budget = typeof args.token_budget === "string" ? Number(args.token_budget) : args.token_budget;
          if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1) {
            throw new Error("token_budget must be a positive integer");
          }
          if (format === "evidence" && invalidEvidenceBudget(budget)) throw new Error(EVIDENCE_BUDGET_ERROR);
          v.tokenBudget = budget;
        }
      }
      return v;
    }
    case "memory_sessions": {
      v.sessionQuery = parseSessionArguments(args);
      return v;
    }
    case "memory_governance_delete": {
      const ids = normalizeStringList(args["memoryIds"]);
      if (ids.length === 0) throw new Error("memoryIds is required");
      v.memoryIds = ids;
      v.reason = (args["reason"] as string) || "plugin skill request";
      return v;
    }
    case "memory_export": {
      const query = new URLSearchParams();
      for (const key of ["maxSessions", "offset", "collectionLimit", "collectionOffset"]) {
        const n = Number(args[key]);
        const min = key === "maxSessions" || key === "collectionLimit" ? 1 : 0;
        if (args[key] !== undefined && Number.isInteger(n) && n >= min) query.set(key, String(n));
      }
      if (typeof args["collections"] === "string") query.set("collections", args["collections"]);
      v.exportQuery = query.toString();
      return v;
    }
    case "memory_audit": {
      v.limit = parseLimit(args["limit"], 50);
      return v;
    }
    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

async function handleProxy(
  v: Validated,
  handle: ProxyHandle,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  switch (v.tool) {
    case "memory_save": {
      const bridgeAgentId = getAgentId();
      const result = await handle.call("/agentmemory/remember", {
        method: "POST",
        body: JSON.stringify({
          content: v.content,
          type: v.type,
          concepts: v.concepts,
          files: v.files,
          ...(v.ttlDays !== undefined && { ttlDays: v.ttlDays }),
          ...(v.sourceObservationIds !== undefined && { sourceObservationIds: v.sourceObservationIds }),
          ...(v.project !== undefined && { project: v.project }),
          ...(v.agentId !== undefined && { agentId: v.agentId }),
          ...(bridgeAgentId !== undefined && { callerAgentId: bridgeAgentId }),
        }),
      });
      return textResponse(result);
    }
    case "memory_recall": {
      const body: Record<string, unknown> = {
        query: v.query,
        limit: v.limit,
        format: v.format ?? "full",
        targetLayer: v.targetLayer,
        project: v.project,
        cwd: v.cwd,
        agentId: v.agentId,
        callerAgentId: isAgentScopeIsolated() ? getAgentId() : undefined,
      };
      if (v.tokenBudget != null) body["token_budget"] = v.tokenBudget;
      const result = await handle.call("/agentmemory/search", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return textResponse(result, v.format !== "evidence");
    }
    case "memory_smart_search": {
      const body: Record<string, unknown> = {
        query: v.query,
        limit: v.limit,
        targetLayer: v.targetLayer,
        project: v.project,
        agentId: v.agentId,
        callerAgentId: isAgentScopeIsolated() ? getAgentId() : undefined,
        expandIds: v.expandIds,
        sessionId: v.sessionId,
        source: v.source,
        includeLessons: v.includeLessons,
      };
      const result = await handle.call("/agentmemory/smart-search", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return textResponse(result, true);
    }
    case "memory_sessions": {
      const sessionQuery = { ...v.sessionQuery };
      const bridgeAgentId = isAgentScopeIsolated() ? getAgentId() : undefined;
      if (bridgeAgentId) sessionQuery["callerAgentId"] = bridgeAgentId;
      const result = await handle.call(
        `/agentmemory/sessions?${new URLSearchParams(sessionQuery)}`,
        { method: "GET" },
      );
      return textResponse(result, true);
    }
    case "memory_governance_delete": {
      const result = await handle.call("/agentmemory/governance/memories", {
        method: "DELETE",
        body: JSON.stringify({ memoryIds: v.memoryIds, reason: v.reason }),
      });
      return textResponse(result);
    }
    case "memory_export": {
      try {
        const result = await handle.call(
          `/agentmemory/export${v.exportQuery ? `?${v.exportQuery}` : ""}`,
          { method: "GET" },
        );
        return textResponse(result, true);
      } catch (err) {
        if (
          err instanceof ProxyCallError &&
          err.status === 413 &&
          err.body != null &&
          typeof err.body === "object" &&
          (err.body as { oversized?: boolean }).oversized === true
        ) {
          return textResponse(err.body, true);
        }
        throw err;
      }
    }
    case "memory_audit": {
      const result = await handle.call(
        `/agentmemory/audit?limit=${v.limit}`,
        { method: "GET" },
      );
      return textResponse(result, true);
    }
    default:
      throw new Error(`Unknown tool: ${v.tool}`);
  }
}

function localFallbackNotice(persisted: boolean, baseUrl: string) {
  const store = persisted
    ? "the local fallback file, which the server does not read"
    : "this process's in-memory fallback store, which is lost when the process exits";
  return {
    storage: "local",
    warning: `agentmemory server at ${baseUrl} did not confirm this call, so it ran against ${store}.`,
  };
}

interface ExpiryRevision {
  forgetAfter?: string;
  updatedAt?: string;
}

function isExpiryRevision(value: unknown): value is ExpiryRevision {
  return typeof value === "object" && value !== null;
}

function isUnchangedExpiredMemory(value: unknown, memory: Memory, now: number): boolean {
  if (typeof value !== "object" || value === null) return false;
  const current = value as Record<string, unknown>;
  return current.id === memory.id
    && current.forgetAfter === memory.forgetAfter
    && current.updatedAt === memory.updatedAt
    && typeof current.forgetAfter === "string"
    && Date.parse(current.forgetAfter) <= now;
}

function deferredPruningNotice(expiryDeferred: boolean) {
  if (!expiryDeferred) return {};
  return {
    pruningDeferred: true,
    warning: "Expired memories were filtered from this response, but deletion and audit logging remain deferred until the fallback store lock is available.",
  };
}

function evidencePruningNotice(expiryDeferred: boolean) {
  if (!expiryDeferred) return undefined;
  return {
    full: deferredPruningNotice(true),
    compact: { pruningDeferred: true },
  };
}

async function liveLocalMemories(kvInstance: InMemoryKV, now = Date.now()): Promise<{ memories: Memory[]; expiryDeferred: boolean }> {
  const memories = await kvInstance.list<Memory>("mem:memories");
  const expired = memories.filter((memory) => memory.forgetAfter && Date.parse(memory.forgetAfter) <= now);
  if (expired.length === 0) return { memories, expiryDeferred: false };
  const auditEntries = new Map<string, AuditEntry>(expired.map((memory) => [
    memory.id,
    prepareAuditEntry("delete", "mem::auto-forget", [memory.id], {
      resource: "memory",
      reason: "auto-forget TTL",
      timestamp: memory.forgetAfter,
      storage: "local",
    }),
  ]));
  const processed: Memory[] = [];
  const renewed = new Map<string, Memory>();
  const transaction = await kvInstance.transact(async (tx) => {
    renewed.clear();
    for (const memory of expired) {
      const current = await tx.get<Memory>("mem:memories", memory.id);
      if (!isUnchangedExpiredMemory(current, memory, now)) {
        if (current && !(current.forgetAfter && Date.parse(current.forgetAfter) <= now)) renewed.set(memory.id, current);
        continue;
      }
      await tx.delete("mem:memories", memory.id);
      const auditEntry = auditEntries.get(memory.id);
      if (auditEntry) await recordPreparedAudit(tx, auditEntry, { notify: false });
      processed.push(memory);
    }
  });
  if (transaction.committed) {
    for (const memory of processed) {
      const auditEntry = auditEntries.get(memory.id);
      if (auditEntry) notifyAuditRecorded(auditEntry);
    }
  } else {
    for (const memory of expired) {
      const auditEntry = auditEntries.get(memory.id);
      const mutation: DeferredMutation = {
        scope: "mem:memories",
        key: memory.id,
        revision: {
          forgetAfter: memory.forgetAfter,
          updatedAt: memory.updatedAt,
        } satisfies ExpiryRevision,
        isEquivalentTo: (existing) => {
          if (!isExpiryRevision(existing.revision)) return false;
          return existing.revision.forgetAfter === memory.forgetAfter
            && existing.revision.updatedAt === memory.updatedAt;
        },
        condition: (value) => isUnchangedExpiredMemory(value, memory, Date.now()),
        apply: (tx) => {
          tx.delete("mem:memories", memory.id);
          if (auditEntry) replayRecordedAuditSync(tx, auditEntry);
        },
        onCommitted: () => {
          if (auditEntry) notifyAuditRecorded(auditEntry);
        },
      };
      kvInstance.deferMutation(mutation);
    }
  }
  const expiredIds = new Set(expired.map((memory) => memory.id));
  const filtered = memories.flatMap((memory) => {
    if (!expiredIds.has(memory.id)) return [memory];
    const current = renewed.get(memory.id);
    return current ? [current] : [];
  });
  const expiryDeferred = !transaction.committed && expired.some((memory) => !renewed.has(memory.id));
  return { memories: filtered, expiryDeferred };
}

async function handleLocal(
  v: Validated,
  kvInstance: InMemoryKV,
  baseUrl: string,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  switch (v.tool) {
    case "memory_save": {
      const id = generateId("mem");
      const isoNow = new Date().toISOString();
      await kvInstance.set("mem:memories", id, {
        id,
        type: v.type,
        title: (v.content || "").slice(0, 80),
        content: v.content,
        concepts: v.concepts,
        files: v.files,
        createdAt: isoNow,
        updatedAt: isoNow,
        strength: 7,
        version: 1,
        isLatest: true,
        sessionIds: [],
        ...(v.ttlDays !== undefined && { forgetAfter: ttlExpiry(v.ttlDays) ?? undefined }),
        ...(v.sourceObservationIds !== undefined && { sourceObservationIds: v.sourceObservationIds }),
        ...(v.project !== undefined && { project: v.project }),
        ...((v.agentId ?? getAgentId()) !== undefined && { agentId: v.agentId ?? getAgentId() }),
      });
      const persisted = kvInstance.persist();
      return textResponse({ saved: id, ...localFallbackNotice(persisted, baseUrl) });
    }

    case "memory_recall":
    case "memory_smart_search": {
      const isolated = isAgentScopeIsolated();
      const agentId = v.agentId === "*" ? undefined : v.agentId ?? (isolated ? getAgentId() : undefined);
      if (isolated && v.agentId !== "*" && !agentId) {
        throw new Error("AGENTMEMORY_AGENT_SCOPE=isolated requires an agentId; pass '*' to read across agents");
      }
      const query = (v.query || "").toLowerCase();
      const limit = Math.min(v.limit ?? DEFAULT_LIMIT, MAX_RECALL_LIMIT);
      const live = v.targetLayer === "observation"
        ? { memories: [] as Memory[], expiryDeferred: false }
        : await liveLocalMemories(kvInstance);
      const all = live.memories;
      const pruningNotice = deferredPruningNotice(live.expiryDeferred);
      const sessions = v.project || v.cwd ? await kvInstance.list<Session>("mem:sessions") : [];
      const sessionsById = new Map(sessions.map((session) => [session.id, session]));
      const scoped = all.filter((memory) => {
        if (memory.isLatest === false || (agentId && memory.agentId !== agentId)) return false;
        const linkedSessions = (memory.sessionIds ?? []).map((id) => sessionsById.get(id));
        if (v.project && (memory.project ? memory.project !== v.project : !linkedSessions.some((session) => session?.project === v.project))) return false;
        if (v.cwd && !linkedSessions.some((session) => session?.cwd === v.cwd)) return false;
        return true;
      });
      if (v.tool === "memory_smart_search" && v.expandIds?.length) {
        const ids = v.expandIds.map((entry) => typeof entry === "string" ? entry : entry.obsId);
        const byId = new Map(scoped.map((memory) => [memory.id, memory]));
        const eligible = ids.filter((id) => byId.has(id));
        const results = eligible.slice(0, 20).map((id) => {
          const observation = memoryToObservation(byId.get(id)!);
          return { obsId: id, sessionId: observation.sessionId, observation, layer: "memory" };
        });
        return textResponse({ mode: "expanded", results, truncated: eligible.length > 20, ...pruningNotice }, true);
      }
      const results = scoped.filter((memory) => {
        const text = [memory.title, memory.content, ...(memory.files ?? []), ...(memory.concepts ?? []), ...(memory.sessionIds ?? []), memory.id]
          .join(" ").toLowerCase();
        return query.split(/\s+/).every((word) => text.includes(word));
      }).slice(0, limit);
      if (v.tool === "memory_recall") {
        const matches: SearchResult[] = results.map((memory) => {
          const observation = memoryToObservation(memory);
          return { sessionId: observation.sessionId, observation, score: 1, layer: "memory" };
        });
        if (v.format === "evidence") {
          return textResponse(
            await buildEvidenceResponse(
              matches,
              v.query!,
              v.tokenBudget,
              false,
              undefined,
              v.limit,
              evidencePruningNotice(live.expiryDeferred),
            ),
          );
        }
        return textResponse({ ...buildRecallResponse(matches, v.format ?? "full", v.tokenBudget, v.query, v.limit), ...pruningNotice }, true);
      }
      return textResponse({ mode: "compact", results: results.map((memory) => ({
        ...memory, type: "decision", memoryType: memory.type, obsId: memory.id, sessionId: memory.sessionIds?.[0] ?? "memory", layer: "memory",
      })), ...pruningNotice }, true);
    }

    case "memory_sessions": {
      const query = v.sessionQuery!;
      const agentId = query.agentId === "*" ? undefined : query.agentId ?? (isAgentScopeIsolated() ? getAgentId() : undefined);
      const sessions = (await kvInstance.list<Session>("mem:sessions"))
        .filter((session) => session && typeof session.id === "string" && session.id.length > 0)
        .filter((session) => !query.project || session.project === query.project)
        .filter((session) => !agentId || session.agentId === agentId);
      const key = (session: Session) => session.startedAt || "";
      const { page, nextCursor } = pageAfterCursor(
        sortByKeyDesc(sessions, key, (session) => session.id), key,
        (session) => session.id, query.cursor, Number(query.limit),
      );
      const withSummary = await Promise.all(page.map(async (session) => {
        const summary = await kvInstance.get("mem:summaries", session.id);
        return summary ? { ...session, summary } : session;
      }));
      return textResponse({ sessions: withSummary, nextCursor }, true);
    }

    case "memory_governance_delete": {
      let deleted = 0;
      for (const id of v.memoryIds || []) {
        const existing = await kvInstance.get("mem:memories", id);
        if (existing) {
          await kvInstance.delete("mem:memories", id);
          deleted++;
        }
      }
      const persisted = kvInstance.persist();
      return textResponse({
        deleted,
        requested: (v.memoryIds || []).length,
        reason: v.reason,
        ...localFallbackNotice(persisted, baseUrl),
      });
    }

    case "memory_export": {
      const { memories, expiryDeferred } = await liveLocalMemories(kvInstance);
      const sessions = await kvInstance.list("mem:sessions");
      return textResponse({ version: VERSION, memories, sessions, ...deferredPruningNotice(expiryDeferred) }, true);
    }

    case "memory_audit": {
      const result = await queryAudit(kvInstance as never, {
        limit: v.limit ?? 50,
      });
      return textResponse(result, true);
    }

    default:
      throw new Error(`Unknown tool: ${v.tool}`);
  }
}

interface ProxiedAgentIdentity {
  agentId?: string;
  agentScope?: "shared" | "isolated";
}

function proxiedAgentIdentity(): ProxiedAgentIdentity {
  const scope = loadAgentScope();
  if (!scope) return {};
  return { agentId: scope.agentId, agentScope: scope.mode };
}

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

async function handleProxyGeneric(
  toolName: string,
  args: Record<string, unknown>,
  handle: ProxyHandle,
): Promise<ToolResult> {
  // The server validates arguments for tools outside the local fallback.
  const result = (await handle.call("/agentmemory/mcp/call", {
    method: "POST",
    body: JSON.stringify({ name: toolName, arguments: args, ...proxiedAgentIdentity() }),
  })) as Partial<ToolResult> | null;
  if (result && Array.isArray(result.content)) {
    return {
      content: result.content,
      ...(typeof result.isError === "boolean" && { isError: result.isError }),
    };
  }
  return textResponse(result, true);
}

async function callWorkspace(tool: string, args: Record<string, unknown>) {
  const token = process.env.AGENTMEMORY_WORKSPACE_TOKEN;
  const origin = process.env.AGENTMEMORY_URL;
  if (!token || !/^\S{32,512}$/.test(token) || !origin) {
    throw new Error("Set AGENTMEMORY_URL and a valid AGENTMEMORY_WORKSPACE_TOKEN");
  }
  const url = new URL(origin);
  if (!secretTransportAllowed(origin) || !["https:", "http:"].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Use an HTTPS or loopback workspace origin without credentials, path or query");
  }
  const body = JSON.stringify(workspaceArguments(tool, args));
  const response = await fetch(new URL("/agentmemory/workspace", url), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body,
  });
  if (!response.ok) throw new Error("Workspace request failed (HTTP " + response.status + ")");
  return textResponse(await response.json());
}

export async function handleToolCall(
  toolName: string,
  args: Record<string, unknown>,
  kvInstance: InMemoryKV = kv,
): Promise<ToolResult> {
  if (workspaceMode) return callWorkspace(toolName, args);
  const handle = await resolveHandle();
  announceMode(handle);

  if (!IMPLEMENTED_TOOLS.has(toolName)) {
    if (handle.mode === "proxy") {
      try {
        return await handleProxyGeneric(toolName, args, handle);
      } catch (err) {
        process.stderr.write(
          `[@agentmemory/mcp] proxy call failed for ${toolName}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        invalidateHandle();
        throw err;
      }
    }
    throw new Error(
      `Unknown tool: ${toolName} (local fallback supports only ${[...IMPLEMENTED_TOOLS].join(", ")}; start an agentmemory server and set AGENTMEMORY_URL to use the server's enabled tools)`,
    );
  }

  const validated = validate(toolName, args);
  if (handle.mode === "proxy") {
    try {
      return await handleProxy(validated, handle);
    } catch (err) {
      invalidateHandle();
      // A failed daemon query says nothing about matches in the user's store.
      if (
        toolName === "memory_sessions" ||
        toolName === "memory_recall" ||
        toolName === "memory_smart_search" ||
        isConfigurationError(err) ||
        isProxyRequired()
      ) {
        throw err;
      }
      process.stderr.write(
        `[@agentmemory/mcp] proxy call failed for ${toolName}: ${err instanceof Error ? err.message : String(err)}; invalidating handle and falling back to local KV\n`,
      );
    }
  }
  return handleLocal(validated, kvInstance, handle.baseUrl);
}

export async function handleToolsList(): Promise<{ tools: unknown[] }> {
  if (workspaceMode) return { tools: getAllTools("workspace") };
  const debug = process.env["AGENTMEMORY_DEBUG"] === "1" || process.env["AGENTMEMORY_DEBUG"] === "true";
  const handle = await resolveHandle();
  announceMode(handle);
  if (debug) {
    process.stderr.write(
      `[@agentmemory/mcp] tools/list: handle.mode=${handle.mode}${handle.mode === "proxy" ? ` baseUrl=${handle.baseUrl}` : ""}\n`,
    );
  }
  if (handle.mode === "proxy") {
    try {
      const remote = (await handle.call("/agentmemory/mcp/tools", {
        method: "GET",
      })) as { tools?: unknown } | null;
      if (debug) {
        const shape = remote === null
          ? "null"
          : typeof remote !== "object"
            ? typeof remote
            : `keys=${Object.keys(remote as object).join(",")} toolsType=${Array.isArray((remote as { tools?: unknown }).tools) ? `array(len=${((remote as { tools: unknown[] }).tools).length})` : typeof (remote as { tools?: unknown }).tools}`;
        process.stderr.write(
          `[@agentmemory/mcp] tools/list: remote response shape: ${shape}\n`,
        );
      }
      if (remote && Array.isArray(remote.tools)) {
        if (debug) {
          process.stderr.write(
            `[@agentmemory/mcp] tools/list: returning ${remote.tools.length} tools from server\n`,
          );
        }
        return { tools: remote.tools };
      }
      if (isProxyRequired()) throw new Error("AgentMemory returned an invalid tool inventory");
      process.stderr.write(
        `[@agentmemory/mcp] tools/list: server returned unexpected shape (no .tools array); falling back to local IMPLEMENTED_TOOLS list. Set AGENTMEMORY_DEBUG=1 to inspect response.\n`,
      );
    } catch (err) {
      invalidateHandle();
      if (isConfigurationError(err) || isProxyRequired()) throw err;
      process.stderr.write(
        `[@agentmemory/mcp] tools/list proxy failed: ${err instanceof Error ? err.message : String(err)}; falling back to local list\n`,
      );
    }
  }
  const fallback = getAllTools().filter((t) => IMPLEMENTED_TOOLS.has(t.name));
  if (debug) {
    process.stderr.write(
      `[@agentmemory/mcp] tools/list: returning ${fallback.length} local fallback tools (${fallback.map((t) => t.name).join(",")})\n`,
    );
  }
  return { tools: fallback };
}

const capabilities = {
  tools: { listChanged: false },
  ...(!workspaceMode && { resources: {}, ...skillCapabilities }),
};

async function dispatch(method: string, params: Record<string, unknown>) {
  if (!workspaceMode) {
    const skill = handleSkillRequest(method, params);
    if (skill) return skill;
    if (method === "resources/list") return { resources: listSkillResources(), ttlMs: 300_000, cacheScope: "public" };
    if (method === "resources/templates/list") return { resourceTemplates: [], ttlMs: 300_000, cacheScope: "public" };
    if (method === "resources/read") throw new JsonRpcError(-32602, "Unknown resource");
  }
  switch (method) {
    case "server/discover":
      return {
        supportedVersions,
        capabilities, ttlMs: 300_000, cacheScope: "public",
      };
    case "initialize": {
      const requested = params.protocolVersion;
      const protocolVersion =
        typeof requested === "string" &&
        LEGACY_VERSIONS.includes(requested)
          ? requested
          : LEGACY_VERSIONS[0];
      return {
        protocolVersion,
        capabilities,
        serverInfo: SERVER_INFO,
      };
    }

    case "ping":
    case "notifications/initialized":
      return {};

    case "tools/list":
      return handleToolsList();

    case "tools/call": {
      const toolName = params.name as string;
      const toolArgs = (params.arguments as Record<string, unknown>) || {};
      try {
        return await handleToolCall(toolName, toolArgs);
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }

    default:
      throw new JsonRpcError(-32601, `Unknown method: ${method}`);
  }
}

const transport = createStdioTransport(async (method, params = {}) => {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new JsonRpcError(-32602, "Expected object params");
  }
  const meta = params._meta as Record<string, unknown> | undefined;
  const version = meta?.["io.modelcontextprotocol/protocolVersion"];
  if (version === undefined && method !== "server/discover") return dispatch(method, params);
  if (typeof version !== "string") throw new JsonRpcError(-32602, "Missing protocol version");
  if (version !== MODERN_VERSION) {
    throw new JsonRpcError(-32022, "Unsupported protocol version", {
      supported: supportedVersions, requested: version.slice(0, 128),
    });
  }
  const client = meta?.["io.modelcontextprotocol/clientCapabilities"];
  if (!client || typeof client !== "object" || Array.isArray(client)) {
    throw new JsonRpcError(-32602, "Missing client capabilities");
  }
  if (method === "initialize" || method === "ping") throw new JsonRpcError(-32601, "Legacy method");
  const result = await dispatch(method, params);
  return {
    resultType: "complete",
    ...result,
    ...(method === "tools/list" && { ttlMs: 0, cacheScope: "private" }),
    _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
  };
}, {
  onDisconnect: () => {
    kv.persist();
    process.exit(0);
  },
});

installCrashHandlers({ persist: () => kv.persist() });

process.stderr.write(
  `[@agentmemory/mcp] Standalone MCP server v${SERVER_INFO.version} starting...\n`,
);
transport.start();

process.on("SIGINT", () => {
  kv.persist();
  process.exit(0);
});
process.on("SIGTERM", () => {
  kv.persist();
  process.exit(0);
});
