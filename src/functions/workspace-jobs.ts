import { createHash, randomUUID } from "node:crypto";
import { timingSafeCompare } from "../auth.js";
import type { StateKV } from "../state/kv.js";
import { getWorkspaceRow, listWorkspaceRows, writeWorkspaceRow } from "../state/workspace-recovery.js";
import type { WorkspaceJob } from "../types.js";
import { safeAudit } from "./audit.js";
import { stripPrivateData } from "./privacy.js";
import type { JobRequest } from "./workspace-schema.js";

function state(job: WorkspaceJob, now: number) {
  if (job.completedAt !== undefined) return "completed";
  if (job.cancelledAt !== undefined) return "cancelled";
  if (job.expiresAt <= now) return "expired";
  if (job.runAt > now) return "scheduled";
  if (job.lease && job.lease.until > now) return "leased";
  return "due";
}

function reject(status_code: number, error: string) {
  return { status_code, body: { error } };
}

function fingerprint(values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function snapshot(job: WorkspaceJob) {
  return { id: job.id, author: job.author, content: job.content, revision: job.revision,
    requirements: job.requirements, checkpoint: job.checkpoint, step: job.checkpoint?.step ?? 0,
    attempt: job.attempts, leaseUntil: job.lease?.until, expiresAt: job.expiresAt };
}

// A hint never grants a lease. The single file-store writer updates these
// timestamps under the scope lock. Rebuild after eviction, rollback of the
// clock, or an uncertain write. Redis can have other writers.
type Timing = { id: string; runAt: number; readyAt: number; expiresAt: number };
const queues = new WeakMap<StateKV, Map<string, Schedule>>();
const MAX_SCOPES = 16;
const MAX_PENDING = 4096;

function earlier(a: Pick<WorkspaceJob, "runAt" | "id">, b: Pick<WorkspaceJob, "runAt" | "id">) {
  return a.runAt < b.runAt || (a.runAt === b.runAt && a.id.localeCompare(b.id) < 0);
}

class Schedule {
  private pending = new Map<string, Timing>();
  private wake = Infinity;
  private overflow = Infinity;

  constructor(private checkedAt: number) {}

  update(job: WorkspaceJob) {
    const { id, runAt, expiresAt } = job;
    const readyAt = Math.max(runAt, job.lease?.until ?? runAt);
    if (job.completedAt !== undefined || job.cancelledAt !== undefined || expiresAt <= this.checkedAt || readyAt >= expiresAt) {
      this.pending.delete(id);
    } else if (this.pending.size >= MAX_PENDING && !this.pending.has(id)) {
      // Once an omitted job could be due, only a full scan can establish order.
      this.overflow = Math.min(this.overflow, readyAt);
    } else {
      this.pending.set(id, { id, runAt, readyAt, expiresAt });
      this.wake = Math.min(this.wake, readyAt);
    }
  }

  next(now: number): string | null | undefined {
    if (now < this.checkedAt || now >= this.overflow) return undefined;
    this.checkedAt = now;
    if (now < this.wake) return null;
    this.wake = Infinity;
    let first: Timing | undefined;
    for (const timing of this.pending.values()) {
      if (timing.expiresAt <= now) this.pending.delete(timing.id);
      else if (timing.readyAt > now) this.wake = Math.min(this.wake, timing.readyAt);
      else if (!first || earlier(timing, first)) first = timing;
    }
    if (first) this.wake = now;
    return first?.id ?? null;
  }
}

async function selectJob(kv: StateKV, scope: string) {
  const cached = queues.get(kv)?.get(scope);
  const id = cached?.next(Date.now());
  if (id === null) return;
  if (id !== undefined) {
    const job = await getWorkspaceRow<WorkspaceJob>(kv, scope, id);
    if (job && state(job, Date.now()) === "due") return job;
  }

  const jobs = await listWorkspaceRows<WorkspaceJob>(kv, scope,
    job => job.completedAt === undefined && job.cancelledAt === undefined);
  const now = Date.now();
  const schedule = kv.backend === "file" ? new Schedule(now) : undefined;
  let first: WorkspaceJob | undefined;
  for (const job of jobs) {
    schedule?.update(job);
    if (state(job, now) === "due" && (!first || earlier(job, first))) first = job;
  }
  if (schedule) {
    const scopes = queues.get(kv) ?? new Map<string, Schedule>();
    if (scopes.size >= MAX_SCOPES && !scopes.has(scope)) scopes.delete(scopes.keys().next().value!);
    scopes.set(scope, schedule);
    queues.set(kv, scopes);
  }
  return first;
}

// The workspace holds its queue lock across authorization, selection and
// persistence. A transition replaces one record, including its current lease.
export async function runJob(kv: StateKV, scope: string, actor: string, request: JobRequest) {
  try {
    return await transition(kv, scope, actor, request);
  } catch (error) {
    // Reconcile after a failed read or a durable write that iii did not confirm.
    queues.get(kv)?.delete(scope);
    throw error;
  }
}

async function transition(kv: StateKV, scope: string, actor: string, request: JobRequest) {
  const persist = async (job: WorkspaceJob) => {
    // Never retain superseded instructions, evidence or another worker's receipt.
    const append = (request.op === "claim" && job.attempts === 1) || request.op === "renew" ||
      (request.op === "checkpoint" && request.step === 0);
    await writeWorkspaceRow(kv, scope, job, append);
    queues.get(kv)?.get(scope)?.update(job);
    const operation = request.op === "schedule" ? "action_create" : "action_update";
    await safeAudit(kv, operation, "mem::workspace", [job.id], { transition: request.op }, undefined, actor);
  };
  if (request.op === "schedule") {
    const id = "job_" + fingerprint([scope, actor, request.eventId]);
    const { runAt, expiresAt, requirements } = request;
    const content = stripPrivateData(request.content);
    const signature = fingerprint([content, runAt, expiresAt, requirements]);
    const existing = await getWorkspaceRow<WorkspaceJob>(kv, scope, id);
    if (existing) {
      if (existing.fingerprint !== signature) return reject(409, "Conflicting job event");
      return { status_code: 200, body: { id, replay: true, state: state(existing, Date.now()) } };
    }
    const now = Date.now();
    if (expiresAt <= Math.max(runAt, now)) return reject(400, "Invalid execution window");
    const job: WorkspaceJob = { id, author: actor, fingerprint: signature, content, requirements,
      revision: 1, runAt, expiresAt, attempts: 0, createdAt: new Date(now).toISOString() };
    await persist(job);
    return { status_code: 201, body: { id, replay: false, state: state(job, now) } };
  }

  if (request.op === "claim") {
    const due = await selectJob(kv, scope);
    const now = Date.now();
    if (!due) return { status_code: 200, body: { job: null } };
    const until = Math.min(due.expiresAt, now + request.leaseSeconds * 1000);
    const lease = { worker: actor, receipt: randomUUID(), until };
    const next = { ...due, attempts: due.attempts + 1, lease };
    await persist(next);
    if (until <= Date.now()) return reject(409, "Lease expired during delivery");
    return { status_code: 200, body: { job: { ...snapshot(next), receipt: lease.receipt } } };
  }

  const job = await getWorkspaceRow<WorkspaceJob>(kv, scope, request.id);
  if (!job) return reject(404, "Job not found");
  const now = Date.now();
  const current = state(job, now);
  const step = job.checkpoint?.step ?? job.finalStep ?? 0;
  if (request.op === "status") {
    return { status_code: 200, body: { id: job.id, state: current, runAt: job.runAt, expiresAt: job.expiresAt,
      revision: job.revision, step, attempts: job.attempts,
      completedAt: job.completedAt, cancelledAt: job.cancelledAt } };
  }
  if (request.op === "cancel") {
    if (current === "cancelled") return { status_code: 200, body: { id: job.id, replay: true } };
    if (current === "expired" || current === "completed") return reject(409, "Job already closed");
    const { content: _content, checkpoint: _checkpoint, lease: _lease, ...rest } = job;
    await persist({ ...rest, cancelledAt: now, finalStep: step });
    return { status_code: 200, body: { id: job.id, state: "cancelled" } };
  }
  if (request.op === "steer") {
    if (current === "expired" || current === "completed" || current === "cancelled") return reject(409, "Job already closed");
    if (job.revision !== request.revision) return reject(409, "Stale instructions");
    const revision = job.revision + 1;
    await persist({ ...job, revision, content: stripPrivateData(request.content),
      requirements: request.requirements ?? job.requirements });
    return { status_code: 200, body: { id: job.id, revision, expiresAt: job.expiresAt } };
  }

  if (!job.lease || job.lease.worker !== actor || !timingSafeCompare(job.lease.receipt, request.receipt)) {
    return reject(409, "No matching lease");
  }
  if (request.op === "ack" && current === "completed") {
    if (job.revision !== request.revision || job.finalStep !== request.step) {
      return reject(409, "Acknowledgement does not match completed job");
    }
    return { status_code: 200, body: { id: job.id, replay: true } };
  }
  if (current !== "leased") return reject(409, "Lease no longer active");
  if (request.op === "check") return { status_code: 200, body: { job: snapshot(job) } };
  if (job.revision !== request.revision) return reject(409, "Instructions changed, check the current revision");
  if (request.op === "renew") {
    const until = Math.min(job.expiresAt, Math.max(job.lease.until, now + request.leaseSeconds * 1000));
    await persist({ ...job, lease: { ...job.lease, until } });
    if (until <= Date.now()) return reject(409, "Lease expired during delivery");
    return { status_code: 200, body: { id: job.id, leaseUntil: until } };
  }
  if (step !== request.step) return reject(409, "Stale checkpoint");
  if (request.op === "checkpoint") {
    const checkpoint = { step: request.step + 1, revision: job.revision, worker: actor, savedAt: now,
      progress: stripPrivateData(request.progress), next: stripPrivateData(request.next),
      checks: request.checks.map(c => ({ ...c, evidence: stripPrivateData(c.evidence) })) };
    await persist({ ...job, checkpoint });
    return { status_code: 200, body: { id: job.id, step: checkpoint.step } };
  }

  const checkpoint = job.checkpoint;
  if ((checkpoint && checkpoint.revision !== job.revision) || checkpoint?.checks.some(c => !c.passed) ||
      job.requirements.some(name => !checkpoint?.checks.some(c => c.name === name && c.passed))) {
    return reject(409, "Current checks incomplete");
  }
  const { content: _content, checkpoint: _checkpoint, ...rest } = job;
  await persist({ ...rest, completedAt: now, finalStep: step });
  return { status_code: 200, body: { id: job.id, state: "completed" } };
}
