import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { readPages, type StateKV } from "../state/kv.js";
import { fingerprintId, KV } from "../state/schema.js";
import type { EvictionGuard, MaintenanceJob, MaintenanceTask } from "../types.js";
import { emitLiveEvent } from "../viewer/live-events.js";
import type { MaintenanceCommand } from "./command.js";
import type { MaintenanceRun } from "./meter.js";
import type { MaintenancePolicy } from "./policy.js";

const USAGE = "maintenance:usage";
const BACKOFF = "maintenance:provider";
const PAGE_SIZE = 25;
const HISTORY = 50;
const MAX_BACKOFF_MS = 3_600_000;
const order = { compress: 0, summarize: 1, graph: 2, skill: 3, consolidate: 4, crystallize: 5 };

type Usage = { day: string; daily: number; monthly: number; estimatedDaily: number; estimatedMonthly: number };
type Backoff = { failures: number; until: number };
type Execute = (task: MaintenanceTask, run: MaintenanceRun) => Promise<void>;

const JOB_ID = /^maint_[a-f0-9]{16}$/;

function isCorpusWide(task: MaintenanceTask): boolean {
  return !("sessionId" in task);
}

function jobKey(task: MaintenanceTask) {
  return fingerprintId("maint", JSON.stringify([
    task.operation, "sessionId" in task && task.sessionId,
    "observationId" in task && task.observationId, "expectedRun" in task && task.expectedRun,
  ]));
}

function validJobId(job: MaintenanceJob): boolean {
  return isCorpusWide(job.task) ? JOB_ID.test(job.id) : job.id === jobKey(job.task);
}

async function probe(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: "GET", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(3_000),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

export class MaintenanceQueue {
  private readonly jobs = new Map<string, MaintenanceJob>();
  private readonly lock = `maintenance:${randomUUID()}`;
  private loaded?: Promise<void>;
  private usage?: Usage;
  private usageDirty = false;
  private receipt?: MaintenanceJob;
  private retry: Backoff = { failures: 0, until: 0 };
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private wakeup?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    private readonly kv: StateKV,
    private readonly policy: MaintenancePolicy,
    private readonly available: () => boolean,
    private readonly execute: Execute,
    private readonly now: () => number = Date.now,
    private readonly paused: ReadonlySet<MaintenanceTask["operation"]> = new Set(),
    private readonly onCompleted?: (task: MaintenanceTask) => Promise<void>,
  ) {}

  private ready() {
    return this.loaded ??= this.restore().catch(error => {
      this.loaded = undefined;
      throw error;
    });
  }

  private async restore() {
    this.usage = await this.kv.get<Usage>(KV.config, USAGE) ?? undefined;
    this.retry = await this.kv.get<Backoff>(KV.config, BACKOFF) ?? { failures: 0, until: 0 };
    this.jobs.clear();
    for await (const page of readPages<MaintenanceJob>(this.kv, KV.maintenanceJobs)) {
      for (const job of page) {
        if (!job?.task || !Object.hasOwn(order, job.task.operation) || !validJobId(job)) continue;
        // Only one worker owns a Compose namespace. A running claim on disk died with the old worker.
        this.jobs.set(job.id, job.state === "running" ? { ...job, state: "pending" } : job);
      }
    }
    await this.prune();
  }

  private changed() {
    emitLiveEvent({ id: `maintenance-${this.now()}`, type: "maintenance.changed", data: {} });
  }

  private async save(job: MaintenanceJob) {
    await this.kv.set(KV.maintenanceJobs, job.id, job);
    this.jobs.set(job.id, job);
    this.changed();
  }

  // Retry the receipt, not the model call, if the store went away after a successful dispatch.
  private async flushReceipt() {
    const receipt = this.receipt;
    if (!receipt) return;
    let saved = receipt;
    await withKeyedLock(receipt.id, async () => {
      const current = this.jobs.get(receipt.id);
      if (
        current &&
        (current.task.operation === "summarize" || current.task.operation === "graph") &&
        current.task.evictAfter &&
        receipt.task.operation === current.task.operation &&
        (receipt.task.evictAfter?.sessionHash !== current.task.evictAfter.sessionHash ||
          receipt.task.evictAfter?.observationsHash !== current.task.evictAfter.observationsHash)
      ) {
        saved = { ...receipt, task: { ...receipt.task, evictAfter: current.task.evictAfter } };
      }
      await this.save(saved);
    });
    this.receipt = undefined;
    if (saved.state === "completed") await this.onCompleted?.(saved.task);
  }

  async deferEvictionToGraph(sessionId: string, expectedRun: string, evictAfter: EvictionGuard): Promise<boolean> {
    await this.ready();
    if (this.paused.has("graph")) return false;
    const id = jobKey({ operation: "graph", sessionId, expectedRun });
    return withKeyedLock(id, async () => {
      const job = this.jobs.get(id);
      if (!job || job.task.operation !== "graph" || (job.state !== "pending" && job.state !== "running")) return false;
      if (
        job.task.evictAfter?.sessionHash !== evictAfter.sessionHash ||
        job.task.evictAfter?.observationsHash !== evictAfter.observationsHash
      ) {
        await this.save({ ...job, task: { ...job.task, evictAfter }, updatedAt: this.now() });
      }
      return true;
    });
  }

  private async prune() {
    for (const target of ["completed", "failed"] as const) {
      const history = [...this.jobs.values()]
        .filter(job => job.state === target && (target === "completed" || isCorpusWide(job.task)))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      for (const job of history.slice(HISTORY)) {
        await withKeyedLock(job.id, async () => {
          if (this.jobs.get(job.id) !== job) return;
          await this.kv.delete(KV.maintenanceJobs, job.id);
          this.jobs.delete(job.id);
        });
      }
    }
  }

  private totals(day: string): Usage {
    const prev = this.usage;
    if (prev?.day === day) return prev;
    const month = prev?.day.slice(0, 7) === day.slice(0, 7) ? prev : undefined;
    return { day, daily: 0, monthly: month?.monthly ?? 0, estimatedDaily: 0, estimatedMonthly: month?.estimatedMonthly ?? 0 };
  }

  private async flushUsage() {
    try {
      await this.kv.set(KV.config, USAGE, this.usage);
      this.usageDirty = false;
    } catch (error) {
      this.usageDirty = true;
      throw error;
    }
  }

  private spend(tokens: number, estimated: boolean) {
    return withKeyedLock(`${this.lock}:usage`, async () => {
      const prev = this.totals(this.policy.clock(this.now()).day);
      this.usage = {
        day: prev.day, daily: prev.daily + tokens, monthly: prev.monthly + tokens,
        estimatedDaily: prev.estimatedDaily + (estimated ? tokens : 0),
        estimatedMonthly: prev.estimatedMonthly + (estimated ? tokens : 0),
      };
      await this.flushUsage().catch(() => logger.warn("Maintenance paused until token usage can be saved."));
    });
  }

  private gate(manual = false): MaintenanceRun["deferred"] {
    const now = this.now();
    const { day, open } = this.policy.clock(now);
    if (this.policy.error || this.stopped || (!open && !manual)) return "scheduled";
    const usage = this.totals(day);
    if (this.usageDirty || usage.daily >= (this.policy.dailyLimit ?? Infinity) ||
        usage.monthly >= (this.policy.monthlyLimit ?? Infinity)) return "budget";
    if (now < this.retry.until || !this.available()) return "waiting_provider";
  }

  private async backoff(failures: number) {
    const delay = Math.min(MAX_BACKOFF_MS, this.policy.retryMs * 2 ** Math.min(failures - 1, 16));
    this.retry = { failures, until: failures ? this.now() + delay : 0 };
    await this.kv.set(KV.config, BACKOFF, this.retry);
    this.changed();
  }

  async enqueue(task: MaintenanceTask): Promise<void> {
    await this.ready();
    const lockId = jobKey(task);
    await withKeyedLock(lockId, async () => {
      if (isCorpusWide(task)) {
        for (const prior of this.jobs.values()) {
          if (prior.task.operation === task.operation && (prior.state === "pending" || prior.state === "running")) return;
        }
        const id = fingerprintId("maint", `${task.operation}:${randomUUID()}`);
        const now = this.now();
        await this.save({ id, task, state: "pending", createdAt: now, updatedAt: now, attempts: 0 });
        if (this.policy.clock(now).open) this.wake();
        return;
      }
      const prior = this.jobs.get(lockId);
      if (prior && prior.state !== "completed") {
        if (
          task.operation === "summarize" &&
          task.evictAfter &&
          prior.task.operation === "summarize" &&
          (prior.task.evictAfter?.sessionHash !== task.evictAfter.sessionHash ||
            prior.task.evictAfter?.observationsHash !== task.evictAfter.observationsHash)
        ) {
          await this.save({ ...prior, task: { ...prior.task, evictAfter: task.evictAfter }, updatedAt: this.now() });
        }
        return;
      }
      if (prior && "sessionId" in task && task.operation !== "summarize") return;
      const now = this.now();
      await this.save({ id: lockId, task, state: "pending", createdAt: now, updatedAt: now, attempts: 0 });
      if (this.policy.clock(now).open) this.wake();
    });
  }

  async control(command: MaintenanceCommand) {
    await this.ready();
    if (this.policy.error) return { accepted: 0 };
    const targets = command.action === "retry_failed"
      ? [...this.jobs.values()].filter(job => job.state === "failed")
      : [this.jobs.get(command.id)];
    let accepted = 0;
    for (const job of targets) {
      if (!job || job.state !== (command.action === "run" ? "pending" : "failed") || job.manual) continue;
      if (this.paused.has(job.task.operation)) continue;
      await withKeyedLock(job.id, async () => {
        if (this.jobs.get(job.id) !== job) return;
        await this.save({ ...job, state: "pending", manual: true, updatedAt: this.now() });
        accepted++;
      });
    }
    if (accepted) this.wake();
    return { accepted };
  }

  async status(offset = 0) {
    await this.ready();
    const { day, open } = this.policy.clock(this.now());
    const pending = this.gate() ?? "pending";
    const manual = this.gate(true) ?? "pending";
    const priority = { failed: 0, running: 1, pending: 2, completed: 3 };
    const jobs = [...this.jobs.values()].sort((a, b) => priority[a.state] - priority[b.state] || b.updatedAt - a.updatedAt);
    const state = (job: MaintenanceJob) => {
      if (job.state !== "completed" && this.paused.has(job.task.operation)) return "paused";
      if (job.state === "pending") return job.manual ? manual : pending;
      return job.state;
    };
    const { timezone, windows, dailyLimit, monthlyLimit, retryMs, error } = this.policy;
    return {
      enabled: true, timezone, windows, open, error, retryMs, probeEnabled: !!this.policy.healthUrl,
      nextProbeAt: this.retry.until > this.now() ? this.retry.until : undefined,
      usage: { ...this.totals(day), dailyLimit, monthlyLimit },
      failed: jobs.filter(job => state(job) === "failed").length, total: jobs.length, offset, pageSize: PAGE_SIZE,
      jobs: jobs.slice(offset, offset + PAGE_SIZE).map(job => ({
        id: job.id, operation: job.task.operation, state: state(job),
        createdAt: job.createdAt, updatedAt: job.updatedAt, manual: job.manual,
        failedAt: job.failedAt, lastError: job.lastError, retries: Math.max(0, job.attempts - 1),
      })),
    };
  }

  private async process(job: MaintenanceJob) {
    let manual = false;
    const claim = await withKeyedLock(job.id, async () => {
      const current = this.jobs.get(job.id);
      if (!current || current.state !== "pending" || this.gate(current.manual)) return;
      manual = !!current.manual;
      const running: MaintenanceJob = {
        ...current, state: "running", manual: false, attempts: current.attempts + 1, updatedAt: this.now(),
      };
      await this.save(running);
      return running;
    });
    if (!claim) return;
    const run: MaintenanceRun = {
      ticket: randomUUID(), lock: this.lock, limited: !!(this.policy.dailyLimit || this.policy.monthlyLimit),
      check: () => this.gate(manual), spend: (tokens, estimated) => this.spend(tokens, estimated),
    };
    let failed = false;
    try {
      await this.execute(claim.task, run);
    } catch {
      failed = true;
    } finally {
      run.closed = true;
    }
    const now = this.now();
    const state = run.deferred ? "pending" : failed ? "failed" : "completed";
    const lastError = state === "completed" ? undefined : run.failure ?? (state === "failed" ? "Maintenance operation failed." : undefined);
    this.receipt = {
      ...claim, state, lastError, failedAt: lastError ? now : undefined, updatedAt: now,
    };
    if (run.deferred === "waiting_provider") await this.backoff(this.retry.failures + 1);
    else if (this.retry.failures) await this.backoff(0);
    await this.flushReceipt();
  }

  private async flushPendingWrites() {
    if (this.usageDirty) await withKeyedLock(`${this.lock}:usage`, () => this.flushUsage());
    await this.flushReceipt();
  }

  private async drain() {
    await this.ready();
    await this.flushPendingWrites();
    if (this.gate(true)) return;
    const open = this.policy.clock(this.now()).open;
    const pending = [...this.jobs.values()].filter(job =>
      job.state === "pending" && (open || job.manual) && !this.paused.has(job.task.operation))
      .sort((a, b) => Number(!!b.manual) - Number(!!a.manual) ||
        order[a.task.operation] - order[b.task.operation] || a.createdAt - b.createdAt);
    if (!pending.length) return;
    if (this.policy.healthUrl && !await probe(this.policy.healthUrl)) {
      await this.backoff(this.retry.failures + 1);
      return;
    }
    for (const job of pending.slice(0, PAGE_SIZE)) {
      if (this.gate(job.manual)) break;
      await this.process(job);
    }
    await this.prune();
    if (pending.length > PAGE_SIZE && !this.gate(pending[PAGE_SIZE].manual)) this.wake();
  }

  tick(): Promise<void> {
    return this.active ??= this.drain().finally(() => { this.active = undefined; });
  }

  private wake() {
    if (!this.timer || this.wakeup || this.stopped) return;
    this.wakeup = setTimeout(() => {
      this.wakeup = undefined;
      void this.tick().catch(() => logger.warn("Maintenance state unavailable. Retrying on the next tick."));
    }, 50);
    this.wakeup.unref();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.wake(), Math.min(this.policy.retryMs, 15_000));
    this.timer.unref();
    this.wake();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.wakeup);
    try {
      await this.active;
    } finally {
      await this.flushPendingWrites();
    }
  }
}
