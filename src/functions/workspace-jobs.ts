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

// The workspace holds its queue lock across authorization, selection and
// persistence. A transition replaces one record, including its current lease.
export async function runJob(kv: StateKV, scope: string, actor: string, request: JobRequest) {
  const persist = async (job: WorkspaceJob) => {
    // Never retain superseded instructions, evidence or another worker's receipt.
    const append = (request.op === "claim" && job.attempts === 1) || request.op === "renew" ||
      (request.op === "checkpoint" && request.step === 0);
    await writeWorkspaceRow(kv, scope, job, append);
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
    const jobs = await listWorkspaceRows<WorkspaceJob>(kv, scope);
    const now = Date.now();
    const due = jobs.filter(job => state(job, now) === "due")
      .sort((a, b) => a.runAt - b.runAt || a.id.localeCompare(b.id))[0];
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
