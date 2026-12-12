import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { IIIClient } from "iii-sdk";
import { z } from "zod";
import { timingSafeCompare } from "../auth.js";
import { agentmemoryHomeDir } from "../secret-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { collectAll, type StateKV } from "../state/kv.js";
import { generateId, KV } from "../state/schema.js";
import type { WorkspaceRecord } from "../types.js";
import { recordAudit, safeAudit } from "./audit.js";
import { runJob } from "./workspace-jobs.js";
import { EvidenceIndex } from "./evidence.js";
import { stripPrivateData } from "./privacy.js";

const name = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const text = (max: number) => z.string().max(max).refine(value => value.trim().length > 0);
const permission = z.enum(["read", "write", "forget", "export", "schedule", "run", "steer", "cancel"]);
const grant = z.strictObject({ team: name, permissions: z.array(permission) });
const policy = z.strictObject({
  principals: z.array(z.strictObject({
    id: name, tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
    expiresAt: z.number().int().optional(), grants: z.array(grant).default([]),
  })),
});

const target = { project: text(256), team: name.optional() };
const message = z.strictObject({
  role: text(64), content: text(128_000),
  timestamp: z.number().int().min(-8640000000000000).max(8640000000000000).optional(),
});
const time = z.number().int().nonnegative().max(8640000000000000);
const job = { ...target, id: z.string().regex(/^job_[0-9a-f]{64}$/) };
const lease = { ...job, receipt: z.string().uuid() };
const duration = z.number().int().min(1).max(3600).default(60);
const revision = z.number().int().positive();
const step = z.number().int().nonnegative();
const requirements = z.array(name).max(32).refine(items => new Set(items).size === items.length);
const checks = z.array(z.strictObject({ name, passed: z.boolean(), evidence: text(2048) }))
  .max(32).refine(items => new Set(items.map(c => c.name)).size === items.length);

const jobs = [
  z.strictObject({ ...target, op: z.literal("schedule"), eventId: text(512), runAt: time, expiresAt: time,
    content: text(32_000), requirements: requirements.default([]) }),
  z.strictObject({ ...target, op: z.literal("claim"), leaseSeconds: duration }),
  z.strictObject({ ...lease, op: z.literal("check") }),
  z.strictObject({ ...lease, op: z.literal("renew"), revision, leaseSeconds: duration }),
  z.strictObject({ ...lease, op: z.literal("checkpoint"), revision, step,
    progress: text(4096), next: text(4096), checks }),
  z.strictObject({ ...lease, op: z.literal("ack"), revision, step }),
  z.strictObject({ ...job, op: z.literal("steer"), revision, content: text(32_000), requirements: requirements.optional() }),
  z.strictObject({ ...job, op: z.literal("cancel") }),
  z.strictObject({ ...job, op: z.literal("status") }),
] as const;
export type JobRequest = z.infer<typeof jobs[number]>;

const input = z.discriminatedUnion("op", [
  ...jobs,
  z.strictObject({ ...target, op: z.literal("save"), messages: z.array(message).min(1).max(512),
    session: text(256).optional(), eventId: text(512).optional() }),
  z.strictObject({ ...target, op: z.literal("search"), query: text(4096),
    limit: z.number().int().min(1).max(100).default(10), expand: z.boolean().default(true) }),
  z.strictObject({ ...target, op: z.literal("get"), id: name }),
  z.strictObject({ ...target, op: z.literal("forget"), id: name }),
  z.strictObject({ ...target, op: z.literal("export") }),
]);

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

export function workspaceRequest(authorization: unknown, body: unknown) {
  if (typeof authorization !== "string" || !/^Bearer [^\s]{32,512}$/.test(authorization)) return;
  const parsed = input.safeParse(body);
  if (!parsed.success) return null;
  return { tokenHash: digest(authorization.slice(7)), request: parsed.data };
}

export function registerWorkspaceFunction(sdk: IIIClient, kv: StateKV): void {
  const cache = new Map<string, EvidenceIndex>();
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
    return withKeyedLock(scope, async () => {
      // A queued request must not inherit a grant that has since been revoked.
      const current = await principal(tokenHash).catch(() => null);
      if (!current || current.id !== actor.id) return error(401, "Unauthorized");
      const required = requiredPermission[request.op];
      if (request.team && !current.grants.some(g => g.team === request.team && g.permissions.includes(required))) {
        return error(403, "Permission denied");
      }

      if (request.op === "save") {
        const messages = request.messages.map(row => ({
          ...row, role: stripPrivateData(row.role), content: stripPrivateData(row.content),
        }));
        const id = request.eventId
          ? "evt_" + digest(JSON.stringify([scope, actor.id, request.eventId]))
          : generateId("note");
        const session = stripPrivateData(request.session ?? id);
        const fingerprint = digest(JSON.stringify([session, messages]));
        if (request.eventId) {
          const previous = await kv.get<WorkspaceRecord>(scope, id);
          if (previous?.forgottenAt) return error(410, "Record forgotten");
          if (previous) return previous.fingerprint === fingerprint
            ? { status_code: 200, body: { id, replay: true } }
            : error(409, "Event conflicts with an earlier write");
        }
        const record: WorkspaceRecord = { id, author: actor.id, session, fingerprint, messages,
          createdAt: new Date().toISOString() };
        cache.delete(scope);
        await kv.set(scope, id, record);
        await safeAudit(kv, "remember", "mem::workspace", [id], {}, undefined, actor.id);
        return { status_code: 201, body: { id, replay: false } };
      }

      if (request.op === "get" || request.op === "forget") {
        const row = await kv.get<WorkspaceRecord>(scope, request.id);
        if (!row || row.forgottenAt) return error(404, "Record not found");
        if (request.op === "get") return { status_code: 200, body: { record: row } };
        // Retain only a tombstone so a delayed retry cannot resurrect forgotten text.
        cache.delete(scope);
        await kv.set(scope, row.id, { id: row.id, forgottenAt: new Date().toISOString() });
        await safeAudit(kv, "forget", "mem::workspace", [row.id], {}, undefined, actor.id);
        return { status_code: 200, body: { id: row.id } };
      }

      if (!memoryOp) {
        return runJob(kv, scope, actor.id, request);
      }
      const records = async () => (await collectAll<WorkspaceRecord>(kv, scope)).filter(r => !r.forgottenAt);
      if (request.op === "export") {
        const data = await records();
        await recordAudit(kv, "export", "mem::workspace", [], { count: data.length }, undefined, actor.id);
        return { status_code: 200, body: { records: data } };
      }
      let index = cache.get(scope);
      if (!index) {
        index = new EvidenceIndex(await records());
        if (cache.size >= 16) cache.delete(cache.keys().next().value!);
        cache.set(scope, index);
      }
      return { status_code: 200, body: { results: index.search(request.query, request.limit, request.expand) } };
    });
  });
}
