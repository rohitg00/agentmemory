import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV, fingerprintId, generateId } from "../state/schema.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import type { Action, ActionEdge, AuditEntry, CompressedObservation, FunctionMetrics, Sentinel, Session } from "../types.js";
import { unblockAction } from "./actions.js";
import { auditMonthOf, listAuditMonthsDesc, recordAudit } from "./audit.js";

const VALID_TYPES: Sentinel["type"][] = [
  "webhook",
  "timer",
  "threshold",
  "pattern",
  "approval",
  "custom",
];

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const armedTimers = new WeakMap<StateKV, Map<string, () => void>>();

function setLongTimeout(callback: () => void, deadline: number): () => void {
  let timer: ReturnType<typeof setTimeout>;
  function schedule(remaining: number): void {
    timer = setTimeout(() => {
      const left = deadline - Date.now();
      if (left <= 0) callback();
      else schedule(left);
    }, Math.min(Math.max(remaining, 0), MAX_TIMER_DELAY_MS)).unref();
  }
  schedule(deadline - Date.now());
  return () => clearTimeout(timer);
}

function timerDue(sentinel: Sentinel): number {
  const duration = sentinel.type === "timer" ? sentinel.config?.durationMs : undefined;
  return typeof duration === "number" && duration > 0 && Number.isFinite(duration)
    ? Date.parse(sentinel.createdAt) + Math.ceil(duration)
    : Infinity;
}

function timerDeadline(sentinel: Sentinel): number {
  const due = timerDue(sentinel);
  return sentinel.expiresAt ? Math.min(due, Date.parse(sentinel.expiresAt)) : due;
}

function armTimer(kv: StateKV, id: string, deadline: number): void {
  if (!Number.isFinite(deadline)) return;
  let timers = armedTimers.get(kv);
  if (!timers) {
    timers = new Map();
    armedTimers.set(kv, timers);
  }
  timers.get(id)?.();
  timers.set(id, setLongTimeout(() => {
    timers.delete(id);
    checkTimer(kv, id, true).catch((err) => console.error("sentinel timer callback failed", id, err));
  }, deadline));
}

async function loadSentinelGates(kv: StateKV): Promise<Map<string, Set<string>>> {
  const gates = new Map<string, Set<string>>();
  for await (const page of kv.iterate<ActionEdge>(KV.actionEdges)) {
    for (const edge of page) {
      if (edge.type !== "gated_by") continue;
      let sources = gates.get(edge.targetActionId);
      if (!sources) gates.set(edge.targetActionId, sources = new Set());
      sources.add(edge.sourceActionId);
    }
  }
  return gates;
}

export async function rearmTimerSentinels(kv: StateKV): Promise<void> {
  let gates: Map<string, Set<string>> | undefined;
  for await (const page of kv.iterate<Sentinel>(KV.sentinels)) {
    for (const sentinel of page) {
      try {
        if (sentinel.type !== "timer" || sentinel.status !== "watching") continue;
        const deadline = timerDeadline(sentinel);
        if (!Number.isFinite(deadline)) continue;
        if (!Array.isArray(sentinel.linkedActionIds)) {
          console.warn("Skipping timer sentinel with invalid linkedActionIds", sentinel.id);
          continue;
        }
        if (sentinel.linkedActionIds.length > 0) {
          const sources = (gates ??= await loadSentinelGates(kv)).get(sentinel.id);
          const ungated = sentinel.linkedActionIds.filter(id => !sources?.has(id));
          const actions = await Promise.all(ungated.map(id => kv.get<Action>(KV.actions, id)));
          if (actions.some(Boolean)) continue;
        }
        armTimer(kv, sentinel.id, deadline);
      } catch (err) {
        console.warn("Timer sentinel recovery failed", sentinel?.id, err);
      }
    }
  }
}

function pendingExpiry(sentinel: Sentinel): boolean {
  return sentinel.status === "expired" && !!sentinel.triggerAuditPending;
}

// An overdue timer stays eligible for a check when it came due before expiry.
// Expiry wins a tie, including after a restart or a delayed callback.
export function shouldExpireSentinel(sentinel: Sentinel, now: number): boolean {
  if (sentinel.status !== "watching" || !sentinel.expiresAt) return false;
  const expiry = Date.parse(sentinel.expiresAt);
  const due = timerDue(sentinel);
  return expiry <= now && (!Number.isFinite(due) || expiry <= due);
}

async function expireIfDue(kv: StateKV, sentinel: Sentinel, now: number): Promise<boolean> {
  if (pendingExpiry(sentinel)) await finishSentinelTriggerAudit(kv, sentinel);
  if (!shouldExpireSentinel(sentinel, now)) return false;
  sentinel.status = "expired";
  sentinel.triggeredAt = new Date(now).toISOString();
  sentinel.triggerAuditPending = {
    expiryId: generateId("exp"),
    functionId: "mem::sentinel-expire",
    details: { action: "sentinel.expire", status: "expired" },
  };
  await kv.set(KV.sentinels, sentinel.id, sentinel);
  await finishSentinelTriggerAudit(kv, sentinel);
  return true;
}

async function checkTimer(kv: StateKV, id: string, fromCallback = false): Promise<boolean> {
  return withKeyedLock(`mem:sentinel:${id}`, async () => {
    const fresh = await kv.get<Sentinel>(KV.sentinels, id);
    if (!fresh || fresh.type !== "timer" || fresh.status !== "watching") return false;
    const now = Date.now();
    const deadline = timerDeadline(fresh);
    if (!Number.isFinite(deadline)) return false;
    if (deadline > now) {
      // The wall clock can move back while the final callback waits for the lock or the read.
      if (fromCallback) armTimer(kv, id, deadline);
      return false;
    }
    if (await expireIfDue(kv, fresh, now)) return false;
    await fireTimer(kv, fresh, now);
    return true;
  });
}

async function fireTimer(kv: StateKV, sentinel: Sentinel, now: number): Promise<void> {
  const { durationMs } = sentinel.config;
  sentinel.status = "triggered";
  sentinel.triggeredAt = new Date(now).toISOString();
  sentinel.result = { reason: "timer_elapsed", durationMs };
  await saveTriggeredSentinel(kv, sentinel, "mem::sentinel-create", {
    action: "sentinel.timer_trigger",
    reason: "timer_elapsed",
    durationMs,
  });
  await unblockLinkedActions(kv, sentinel);
}

export function registerSentinelsFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::sentinel-create", 
    async (data: {
      name: string;
      type: Sentinel["type"];
      config?: Record<string, unknown>;
      linkedActionIds?: string[];
      expiresInMs?: number;
    }) => {
      if (!data.name || typeof data.name !== "string") {
        return { success: false, error: "name is required" };
      }
      if (!data.type || !VALID_TYPES.includes(data.type)) {
        return {
          success: false,
          error: `type must be one of: ${VALID_TYPES.join(", ")}`,
        };
      }

      if (data.type === "threshold") {
        const cfg = data.config as
          | { metric?: string; operator?: string; value?: number }
          | undefined;
        if (
          !cfg ||
          !cfg.metric ||
          !["gt", "lt", "eq"].includes(cfg.operator || "") ||
          typeof cfg.value !== "number"
        ) {
          return {
            success: false,
            error:
              "threshold config requires metric, operator (gt|lt|eq), and numeric value",
          };
        }
      }

      if (data.type === "pattern") {
        const cfg = data.config as { pattern?: string } | undefined;
        if (!cfg || !cfg.pattern || typeof cfg.pattern !== "string") {
          return {
            success: false,
            error: "pattern config requires a pattern string",
          };
        }
      }

      if (data.type === "webhook") {
        const cfg = data.config as { path?: string } | undefined;
        if (!cfg || !cfg.path || typeof cfg.path !== "string") {
          return {
            success: false,
            error: "webhook config requires a path string",
          };
        }
      }

      if (data.type === "timer") {
        const cfg = data.config as { durationMs?: number } | undefined;
        if (
          !cfg ||
          typeof cfg.durationMs !== "number" ||
          !Number.isFinite(cfg.durationMs) ||
          cfg.durationMs <= 0
        ) {
          return {
            success: false,
            error: "timer config requires a positive durationMs",
          };
        }
      }

      if (data.linkedActionIds && data.linkedActionIds.length > 0) {
        for (const actionId of data.linkedActionIds) {
          const action = await kv.get<Action>(KV.actions, actionId);
          if (!action) {
            return {
              success: false,
              error: `linked action not found: ${actionId}`,
            };
          }
        }
      }

      const now = new Date();
      let expiresAt: string | undefined;
      if (data.expiresInMs !== undefined && data.expiresInMs !== 0) {
        if (!Number.isFinite(data.expiresInMs) || data.expiresInMs < 0) {
          return { success: false, error: "expiresInMs must be a non-negative number" };
        }
        const date = new Date(now.getTime() + Math.ceil(data.expiresInMs));
        if (!Number.isFinite(date.getTime())) {
          return { success: false, error: "expiresInMs exceeds the supported date range" };
        }
        expiresAt = date.toISOString();
      }
      const sentinel: Sentinel = {
        id: generateId("snl"),
        name: data.name.trim(),
        type: data.type,
        status: "watching",
        config: data.config || {},
        createdAt: now.toISOString(),
        linkedActionIds: data.linkedActionIds || [],
        expiresAt,
      };

      await withKeyedLock(`mem:sentinel:${sentinel.id}`, async () => {
        await kv.set(KV.sentinels, sentinel.id, sentinel);
        await recordAudit(kv, "sentinel_create", "mem::sentinel-create", [sentinel.id], {
          action: "sentinel.create",
          type: sentinel.type,
          linkedActionIds: sentinel.linkedActionIds,
        });

        for (const actionId of sentinel.linkedActionIds) {
          const edge: ActionEdge = {
            id: generateId("ae"),
            type: "gated_by",
            sourceActionId: actionId,
            targetActionId: sentinel.id,
            createdAt: now.toISOString(),
          };
          await withKeyedLock(`mem:action:${actionId}`, () =>
            kv.set(KV.actionEdges, edge.id, edge),
          );
          await recordAudit(kv, "sentinel_create", "mem::sentinel-create", [edge.id], {
            action: "sentinel.create.edge",
            sentinelId: sentinel.id,
            sourceActionId: actionId,
          });
        }
      });

      if (data.type === "timer") armTimer(kv, sentinel.id, timerDeadline(sentinel));

      return { success: true, sentinel };
    },
  );

  sdk.registerFunction("mem::sentinel-trigger", 
    async (data: { sentinelId: string; result?: unknown }) => {
      if (!data.sentinelId) {
        return { success: false, error: "sentinelId is required" };
      }

      return withKeyedLock(
        `mem:sentinel:${data.sentinelId}`,
        async () => {
          const sentinel = await kv.get<Sentinel>(
            KV.sentinels,
            data.sentinelId,
          );
          if (!sentinel) {
            return { success: false, error: "sentinel not found" };
          }
          if (sentinel.status === "triggered" && sentinel.unblockingPending) {
            await finishSentinelTriggerAudit(kv, sentinel);
            const unblockedCount = await unblockLinkedActions(kv, sentinel);
            return { success: true, sentinel, unblockedCount };
          }
          const now = Date.now();
          await expireIfDue(kv, sentinel, now);
          if (sentinel.status === "watching" && timerDue(sentinel) <= now) {
            await fireTimer(kv, sentinel, now);
          }
          if (sentinel.status !== "watching") {
            return {
              success: false,
              error: `sentinel already ${sentinel.status}`,
            };
          }

          sentinel.status = "triggered";
          sentinel.triggeredAt = new Date().toISOString();
          sentinel.result = data.result;

          await saveTriggeredSentinel(kv, sentinel, "mem::sentinel-trigger", {
            action: "sentinel.trigger",
            result: data.result,
          });

          let unblockedCount = 0;
          if (sentinel.linkedActionIds.length > 0) {
            unblockedCount = await unblockLinkedActions(kv, sentinel);
          }

          return { success: true, sentinel, unblockedCount };
        },
      );
    },
  );

  sdk.registerFunction("mem::sentinel-check", 
    async () => {
      const sentinels = await kv.list<Sentinel>(KV.sentinels);
      const active = sentinels.filter((s) => s.status === "watching");
      const triggered: string[] = [];

      for (const sentinel of sentinels) {
        const pendingTrigger = sentinel.status === "triggered" && sentinel.unblockingPending;
        if (!pendingTrigger && !pendingExpiry(sentinel)) continue;
        await withKeyedLock(`mem:sentinel:${sentinel.id}`, async () => {
          const fresh = await kv.get<Sentinel>(KV.sentinels, sentinel.id);
          if (!fresh) return;
          if (fresh.status === "expired" || fresh.status === "triggered") await finishSentinelTriggerAudit(kv, fresh);
          if (fresh.status === "triggered" && fresh.unblockingPending) await unblockLinkedActions(kv, fresh);
        });
      }

      for (const sentinel of active) {
        // Process timers that lost their in-memory callback across a restart.
        if (sentinel.type === "timer") {
          if (timerDeadline(sentinel) <= Date.now() && await checkTimer(kv, sentinel.id)) triggered.push(sentinel.id);
          continue;
        }

        if (sentinel.type === "threshold") {
          const cfg = sentinel.config as {
            metric: string;
            operator: "gt" | "lt" | "eq";
            value: number;
          };
          const metrics = await kv.get<FunctionMetrics>(
            KV.metrics,
            cfg.metric,
          );
          if (!metrics) continue;

          const current = metrics.totalCalls;
          let matched = false;
          if (cfg.operator === "gt") matched = current > cfg.value;
          else if (cfg.operator === "lt") matched = current < cfg.value;
          else if (cfg.operator === "eq") matched = current === cfg.value;

          if (matched) {
            await withKeyedLock(
              `mem:sentinel:${sentinel.id}`,
              async () => {
                const fresh = await kv.get<Sentinel>(
                  KV.sentinels,
                  sentinel.id,
                );
                if (!fresh || fresh.status !== "watching" || await expireIfDue(kv, fresh, Date.now())) return;
                fresh.status = "triggered";
                fresh.triggeredAt = new Date().toISOString();
                fresh.result = {
                  reason: "threshold_crossed",
                  metric: cfg.metric,
                  currentValue: current,
                  threshold: cfg.value,
                  operator: cfg.operator,
                };
                await saveTriggeredSentinel(kv, fresh, "mem::sentinel-check", {
                  action: "sentinel.threshold_trigger",
                  result: fresh.result,
                });
                await unblockLinkedActions(kv, fresh);
                triggered.push(fresh.id);
              },
            );
          }
        }

        if (sentinel.type === "pattern") {
          const cfg = sentinel.config as { pattern: string };
          const regex = new RegExp(cfg.pattern, "i");
          const sessions = await kv.list<Session>(KV.sessions);
          let matchedObs: CompressedObservation | null = null;

          for (const session of sessions) {
            const observations = await kv.list<CompressedObservation>(
              KV.observations(session.id),
            );
            const recent = observations
              .filter(
                (o) =>
                  new Date(o.timestamp).getTime() >=
                  new Date(sentinel.createdAt).getTime(),
              )
              .find((o) => regex.test(o.title));
            if (recent) {
              matchedObs = recent;
              break;
            }
          }

          if (matchedObs) {
            await withKeyedLock(
              `mem:sentinel:${sentinel.id}`,
              async () => {
                const fresh = await kv.get<Sentinel>(
                  KV.sentinels,
                  sentinel.id,
                );
                if (!fresh || fresh.status !== "watching" || await expireIfDue(kv, fresh, Date.now())) return;
                fresh.status = "triggered";
                fresh.triggeredAt = new Date().toISOString();
                fresh.result = {
                  reason: "pattern_matched",
                  pattern: cfg.pattern,
                  matchedObservationId: matchedObs!.id,
                  matchedTitle: matchedObs!.title,
                };
                await saveTriggeredSentinel(kv, fresh, "mem::sentinel-check", {
                  action: "sentinel.pattern_trigger",
                  result: fresh.result,
                });
                await unblockLinkedActions(kv, fresh);
                triggered.push(fresh.id);
              },
            );
          }
        }
      }

      return { success: true, triggered, checkedCount: active.length };
    },
  );

  sdk.registerFunction("mem::sentinel-cancel", 
    async (data: { sentinelId: string }) => {
      if (!data.sentinelId) {
        return { success: false, error: "sentinelId is required" };
      }

      return withKeyedLock(
        `mem:sentinel:${data.sentinelId}`,
        async () => {
          const sentinel = await kv.get<Sentinel>(
            KV.sentinels,
            data.sentinelId,
          );
          if (!sentinel) {
            return { success: false, error: "sentinel not found" };
          }
          if (sentinel.status !== "watching") {
            return {
              success: false,
              error: `cannot cancel sentinel with status ${sentinel.status}`,
            };
          }

          sentinel.status = "cancelled";
          await kv.set(KV.sentinels, sentinel.id, sentinel);
          await recordAudit(kv, "sentinel_trigger", "mem::sentinel-cancel", [sentinel.id], {
            action: "sentinel.cancel",
            status: "cancelled",
          });

          return { success: true, sentinel };
        },
      );
    },
  );

  sdk.registerFunction("mem::sentinel-list", 
    async (data: { status?: string; type?: string }) => {
      let sentinels = await kv.list<Sentinel>(KV.sentinels);

      if (data.status) {
        sentinels = sentinels.filter((s) => s.status === data.status);
      }
      if (data.type) {
        sentinels = sentinels.filter((s) => s.type === data.type);
      }

      sentinels.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );

      return { success: true, sentinels };
    },
  );

  sdk.registerFunction("mem::sentinel-expire", 
    async () => {
      const sentinels = await kv.list<Sentinel>(KV.sentinels);
      const now = Date.now();
      let expired = 0;

      for (const sentinel of sentinels) {
        if (pendingExpiry(sentinel) || shouldExpireSentinel(sentinel, now)) {
          const didExpire = await withKeyedLock(
            `mem:sentinel:${sentinel.id}`,
            async () => {
              const fresh = await kv.get<Sentinel>(
                KV.sentinels,
                sentinel.id,
              );
              return fresh ? expireIfDue(kv, fresh, Date.now()) : false;
            },
          );
          if (didExpire) expired++;
        }
      }

      return { success: true, expired };
    },
  );
}

async function saveTriggeredSentinel(
  kv: StateKV,
  sentinel: Sentinel,
  functionId: string,
  details: Record<string, unknown>,
): Promise<void> {
  if (sentinel.linkedActionIds.length > 0) {
    sentinel.unblockingPending = true;
    sentinel.triggerAuditPending = { functionId, details };
  }
  await kv.set(KV.sentinels, sentinel.id, sentinel);
  if (sentinel.triggerAuditPending) await finishSentinelTriggerAudit(kv, sentinel);
  else await recordAudit(kv, "sentinel_trigger", functionId, [sentinel.id], details);
}

async function finishSentinelTriggerAudit(kv: StateKV, sentinel: Sentinel): Promise<void> {
  const { triggerAuditPending, triggeredAt, id, ...audited } = sentinel;
  if (!triggerAuditPending || !triggeredAt) return;
  const { expiryId, functionId, details } = triggerAuditPending;
  let auditId = `aud_trigger_${id}`;
  let alreadyRecorded = false;
  if (expiryId) {
    const expiryAuditId = (candidate: string) => `aud_expire_${id}_${candidate}`;
    auditId = expiryAuditId(expiryId);
    let primaryAvailable = false;
    const month = auditMonthOf(triggeredAt);
    for (let attempt = 0; ; attempt++) {
      const candidate = attempt === 0 ? expiryId
        : fingerprintId("exp_replay", JSON.stringify([id, expiryId, triggeredAt, functionId, attempt - 1]));
      const candidateAuditId = expiryAuditId(candidate);
      const existing = await findExpiryAuditById(kv, candidateAuditId, month);
      if (existing?.operation === "sentinel_trigger" && existing.functionId === functionId &&
          existing.timestamp === triggeredAt && existing.targetIds?.[0] === id) {
        alreadyRecorded = true;
        break;
      }
      if (existing) continue;
      if (attempt === 0) {
        primaryAvailable = true;
        continue;
      }
      if (!primaryAvailable) {
        auditId = candidateAuditId;
        await kv.set(KV.sentinels, id, {
          ...sentinel,
          triggerAuditPending: { ...triggerAuditPending, expiryId: candidate },
        });
      }
      break;
    }
  }
  if (!alreadyRecorded) {
    await recordAudit(kv, "sentinel_trigger", functionId, [id], details,
      undefined, undefined, { id: auditId, timestamp: triggeredAt });
  }
  await kv.set(KV.sentinels, id, { ...audited, id, triggeredAt });
  delete sentinel.triggerAuditPending;
}

async function findExpiryAuditById(kv: StateKV, auditId: string, month: string): Promise<AuditEntry | null> {
  const existing = await kv.get<AuditEntry>(KV.audit, auditId);
  const current = await kv.get<AuditEntry>(KV.auditMonth(month), auditId);
  if (current || existing) return current ?? existing;
  for (const other of await listAuditMonthsDesc(kv)) {
    if (other === month) continue;
    const entry = await kv.get<AuditEntry>(KV.auditMonth(other), auditId);
    if (entry) return entry;
  }
  return null;
}

async function unblockLinkedActions(
  kv: StateKV,
  sentinel: Sentinel,
): Promise<number> {
  let unblockedCount = 0;
  const edges = sentinel.linkedActionIds.length > 0
    ? await kv.list<ActionEdge>(KV.actionEdges)
    : [];
  const gated = new Set(edges
    .filter((edge) => edge.type === "gated_by" && edge.targetActionId === sentinel.id)
    .map((edge) => edge.sourceActionId));

  for (const actionId of sentinel.linkedActionIds) {
    if (gated.has(actionId) && await unblockAction(kv, actionId, "mem::sentinel-unblock", {
      action: "action.unblocked",
      sentinelId: sentinel.id,
    })) unblockedCount++;
  }

  if (sentinel.unblockingPending) {
    const { unblockingPending, ...finished } = sentinel;
    await kv.set(KV.sentinels, sentinel.id, finished);
    delete sentinel.unblockingPending;
  }
  return unblockedCount;
}
