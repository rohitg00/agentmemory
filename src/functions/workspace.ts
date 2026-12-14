import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { IIIClient } from "iii-sdk";
import { z } from "zod";
import { input, name } from "./workspace-schema.js";
import { timingSafeCompare } from "../auth.js";
import { agentmemoryHomeDir } from "../secret-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import type { StateKV } from "../state/kv.js";
import { getWorkspaceRow, listWorkspaceRows, writeWorkspaceRow, WorkspaceStorageError } from "../state/workspace-recovery.js";
import { generateId, KV } from "../state/schema.js";
import type { WorkspaceRecord } from "../types.js";
import { recordAudit, safeAudit } from "./audit.js";
import { runJob } from "./workspace-jobs.js";
import { EvidenceIndex } from "./evidence.js";
import { stripPrivateData } from "./privacy.js";

const permission = z.enum(["read", "write", "forget", "export", "schedule", "run", "steer", "cancel"]);
const grant = z.strictObject({ team: name, permissions: z.array(permission) });
const policy = z.strictObject({
  principals: z.array(z.strictObject({
    id: name, tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
    expiresAt: z.number().int().optional(), grants: z.array(grant).default([]),
  })),
});

const requiredPermission = {
  save: "write", get: "read", search: "read", forget: "forget", export: "export",
  schedule: "schedule", claim: "run", check: "run", renew: "run", checkpoint: "run",
  ack: "run", steer: "steer", cancel: "cancel", status: "read",
} as const satisfies Record<z.infer<typeof input>["op"], z.infer<typeof permission>>;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function error(status_code: number, reason: string) {
  return { status_code, body: { error: reason } };
}

async function principal(tokenHash: string) {
  const raw = await readFile(join(agentmemoryHomeDir(), "workspaces.json"), "utf8");
  const { principals } = policy.parse(JSON.parse(raw));
  if (new Set(principals.map(p => p.id)).size !== principals.length ||
      new Set(principals.map(p => p.tokenSha256)).size !== principals.length) throw new Error("Duplicate identity");
  const actor = principals.find(p => timingSafeCompare(p.tokenSha256, tokenHash));
  if (actor && (actor.expiresAt === undefined || actor.expiresAt > Date.now())) return actor;
}

function tokenDigest(authorization: unknown) {
  if (typeof authorization !== "string" || !/^Bearer [^\s]{32,512}$/.test(authorization)) return;
  return digest(authorization.slice(7));
}

export async function authorizedWorkspace(authorization: unknown): Promise<boolean> {
  const hash = tokenDigest(authorization);
  return !!hash && !!await principal(hash).catch(() => null);
}

export function workspaceRequest(authorization: unknown, body: unknown) {
  const tokenHash = tokenDigest(authorization);
  if (!tokenHash) return;
  const parsed = input.safeParse(body);
  if (!parsed.success) return null;
  const request = parsed.data;
  if (request.op === "search" && request.from !== undefined && request.until !== undefined &&
      request.from >= request.until) return null;
  return { tokenHash, request };
}

class WorkspaceHistory {
  readonly supersededBy = new Map<string, string>();
  readonly records: WorkspaceRecord[];
  private current?: EvidenceIndex;

  constructor(rows: WorkspaceRecord[]) {
    for (const row of rows) {
      // A forgotten correction must never bring back the earlier decision.
      if (row.supersedes) this.supersededBy.set(row.supersedes, row.id);
    }
    this.records = rows.filter(row => !row.forgottenAt);
  }

  append(record: WorkspaceRecord) {
    if (!this.current?.append(record)) return false;
    this.records.push(record);
    return true;
  }

  get index() {
    return this.current ??= new EvidenceIndex(this.records.filter(row => !this.supersededBy.has(row.id)));
  }
}

export function registerWorkspaceFunction(sdk: IIIClient, kv: StateKV): void {
  const cache = new Map<string, WorkspaceHistory>();
  async function history(scope: string) {
    const hit = cache.get(scope);
    if (hit) return hit;
    const snapshot = new WorkspaceHistory(await listWorkspaceRows<WorkspaceRecord>(kv, scope));
    if (cache.size >= 16) cache.delete(cache.keys().next().value!);
    cache.set(scope, snapshot);
    return snapshot;
  }
  sdk.registerFunction("mem::workspace", async ({ tokenHash, request }: NonNullable<ReturnType<typeof workspaceRequest>>) => {
    const actor = await principal(tokenHash).catch(() => null);
    if (actor === null) return error(503, "Workspace policy unavailable");
    if (!actor) return error(401, "Unauthorized");
    const memoryOp = request.op === "save" || request.op === "get" || request.op === "forget" ||
      request.op === "search" || request.op === "export";
    const scopeFor = memoryOp ? KV.workspace : (hash: string) => KV.workspaceJobs(KV.workspace(hash));
    const scope = scopeFor(digest(JSON.stringify([
      request.team ? "team" : "private", request.team ?? actor.id, request.project,
    ])));
    const checkGrant = async () => {
      const current = await principal(tokenHash).catch(() => null);
      if (!current || current.id !== actor.id) return error(401, "Unauthorized");
      if (!request.team) return;
      const has = (right: z.infer<typeof permission>) => current.grants.some(
        g => g.team === request.team && g.permissions.includes(right),
      );
      if (!has(requiredPermission[request.op])) return error(403, "Permission denied");
      if (request.op === "save" && request.supersedes && !has("forget")) return error(403, "Permission denied");
    };
    return withKeyedLock(scope, async () => {
      const denied = await checkGrant();
      if (denied) return denied;

      if (request.op === "save") {
        const messages = request.messages.map(row => ({
          ...row, role: stripPrivateData(row.role), content: stripPrivateData(row.content),
        }));
        const id = request.eventId
          ? "evt_" + digest(JSON.stringify([scope, actor.id, request.eventId]))
          : generateId("note");
        const session = stripPrivateData(request.session ?? id);
        const summary = request.summary === undefined ? undefined : stripPrivateData(request.summary);
        const supersedes = request.supersedes;
        const fingerprint = digest(JSON.stringify(
          summary === undefined && !supersedes ? [session, messages] : [session, messages, summary, supersedes],
        ));
        if (request.eventId) {
          const previous = await getWorkspaceRow<WorkspaceRecord>(kv, scope, id);
          if (previous?.forgottenAt) return error(410, "Record forgotten");
          if (previous) return previous.fingerprint === fingerprint
            ? { status_code: 200, body: { id, replay: true } }
            : error(409, "Event conflicts with an earlier write");
        }
        if (supersedes) {
          const target = await getWorkspaceRow<WorkspaceRecord>(kv, scope, supersedes);
          if (!target || target.forgottenAt) return error(404, "Record not found");
          if ((await history(scope)).supersededBy.has(supersedes)) return error(409, "Record already superseded");
        }
        const record: WorkspaceRecord = { id, author: actor.id, session, fingerprint, messages,
          ...(summary && { summary }), ...(supersedes && { supersedes }), createdAt: new Date().toISOString() };
        try {
          await writeWorkspaceRow(kv, scope, record);
          if (!cache.get(scope)?.append(record)) cache.delete(scope);
        } catch (cause) {
          cache.delete(scope);
          throw cause;
        }
        await safeAudit(kv, "remember", "mem::workspace", [id], {}, undefined, actor.id);
        return { status_code: 201, body: { id, replay: false } };
      }

      if (request.op === "get" || request.op === "forget") {
        const row = await getWorkspaceRow<WorkspaceRecord>(kv, scope, request.id);
        if (!row || row.forgottenAt) return error(404, "Record not found");
        if (request.op === "get") {
          const snapshot = await history(scope);
          const supersededBy = snapshot.supersededBy.get(row.id);
          if (!request.window) return { status_code: 200, body: { record: row, ...(supersededBy && { supersededBy }) } };
          if (supersededBy) return error(409, "Record superseded");
          const window = snapshot.index.window(row.id, request.window);
          if (!window) return error(404, "Passage not found");
          return { status_code: 200, body: { window } };
        }
        cache.delete(scope);
        await writeWorkspaceRow(kv, scope, { id: row.id, forgottenAt: new Date().toISOString(),
          ...(row.supersedes && { supersedes: row.supersedes }) });
        await safeAudit(kv, "forget", "mem::workspace", [row.id], {}, undefined, actor.id);
        return { status_code: 200, body: { id: row.id } };
      }

      if (!memoryOp) {
        return runJob(kv, scope, actor.id, request);
      }
      const snapshot = await history(scope);
      if (request.op === "export") {
        const data = snapshot.records.map(row => {
          const supersededBy = snapshot.supersededBy.get(row.id);
          return supersededBy ? { ...row, supersededBy } : row;
        });
        await recordAudit(kv, "export", "mem::workspace", [], { count: data.length }, undefined, actor.id);
        return { status_code: 200, body: { records: data } };
      }
      const index = snapshot.index;
      if (request.ranking === "hybrid") {
        try {
          const results = await index.hybrid(sdk, stripPrivateData(request.query), request.limit, request.expand, request);
          return (await checkGrant()) ?? { status_code: 200, body: { indexedSessions: index.indexedSessions, results } };
        } catch {
          return error(503, "Workspace embedding worker unavailable");
        }
      }
      return { status_code: 200, body: { indexedSessions: index.indexedSessions,
        results: index.search(request.query, request.limit, request.expand, request) } };
    }).catch(cause => {
      if (!(cause instanceof WorkspaceStorageError)) throw cause;
      cache.delete(scope);
      return error(503, cause.message);
    });
  });
}
