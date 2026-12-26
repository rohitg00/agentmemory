import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV, generateId } from "../state/schema.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import type { Action, ActionEdge, CompressedObservation, FunctionMetrics, Sentinel, Session } from "../types.js";
import { unblockAction } from "./actions.js";
import { recordAudit } from "./audit.js";

const VALID_TYPES: Sentinel["type"][] = [
  "webhook",
  "timer",
  "threshold",
  "pattern",
  "approval",
  "custom",
];

const MAX_TIMER_DELAY_MS = 2_147_483_647;

function setLongTimeout(callback: () => void, delayMs: number): void {
  if (delayMs <= MAX_TIMER_DELAY_MS) {
    setTimeout(callback, delayMs);
    return;
  }
  setTimeout(() => setLongTimeout(callback, delayMs - MAX_TIMER_DELAY_MS), MAX_TIMER_DELAY_MS);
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
      const sentinel: Sentinel = {
        id: generateId("snl"),
        name: data.name.trim(),
        type: data.type,
        status: "watching",
        config: data.config || {},
        createdAt: now.toISOString(),
        linkedActionIds: data.linkedActionIds || [],
        expiresAt: data.expiresInMs
          ? new Date(now.getTime() + data.expiresInMs).toISOString()
          : undefined,
      };

      await kv.set(KV.sentinels, sentinel.id, sentinel);
      await recordAudit(kv, "sentinel_create", "mem::sentinel-create", [sentinel.id], {
        action: "sentinel.create",
        type: sentinel.type,
        linkedActionIds: sentinel.linkedActionIds,
      });

      if (data.linkedActionIds && data.linkedActionIds.length > 0) {
        for (const actionId of data.linkedActionIds) {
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
      }

      if (data.type === "timer") {
        const durationMs = (data.config as { durationMs: number }).durationMs;
        setLongTimeout(async () => {
          try {
            await withKeyedLock(`mem:sentinel:${sentinel.id}`, async () => {
              const fresh = await kv.get<Sentinel>(KV.sentinels, sentinel.id);
              if (!fresh || fresh.status !== "watching") return;
              fresh.status = "triggered";
              fresh.triggeredAt = new Date().toISOString();
              fresh.result = { reason: "timer_elapsed", durationMs };
              await saveTriggeredSentinel(kv, fresh, "mem::sentinel-create", {
                action: "sentinel.timer_trigger",
                reason: "timer_elapsed",
                durationMs,
              });
              await unblockLinkedActions(kv, fresh);
            });
          } catch (err) {
            console.error("sentinel timer callback failed", sentinel.id, err);
          }
        }, durationMs);
      }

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
        if (sentinel.status !== "triggered" || !sentinel.unblockingPending) continue;
        await withKeyedLock(`mem:sentinel:${sentinel.id}`, async () => {
          const fresh = await kv.get<Sentinel>(KV.sentinels, sentinel.id);
          if (fresh?.status === "triggered" && fresh.unblockingPending) {
            await finishSentinelTriggerAudit(kv, fresh);
            await unblockLinkedActions(kv, fresh);
          }
        });
      }

      for (const sentinel of active) {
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
                if (!fresh || fresh.status !== "watching") return;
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
              },
            );
            triggered.push(sentinel.id);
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
                if (!fresh || fresh.status !== "watching") return;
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
              },
            );
            triggered.push(sentinel.id);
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
        if (
          sentinel.status === "watching" &&
          sentinel.expiresAt &&
          new Date(sentinel.expiresAt).getTime() <= now
        ) {
          const didExpire = await withKeyedLock(
            `mem:sentinel:${sentinel.id}`,
            async () => {
              const fresh = await kv.get<Sentinel>(
                KV.sentinels,
                sentinel.id,
              );
              if (!fresh || fresh.status !== "watching") return false;
              fresh.status = "expired";
              fresh.triggeredAt = new Date().toISOString();
              await kv.set(KV.sentinels, fresh.id, fresh);
              await recordAudit(kv, "sentinel_trigger", "mem::sentinel-expire", [fresh.id], {
                action: "sentinel.expire",
                status: "expired",
              });
              return true;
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
  await recordAudit(kv, "sentinel_trigger", triggerAuditPending.functionId, [id], triggerAuditPending.details,
    undefined, undefined, { id: `aud_trigger_${id}`, timestamp: triggeredAt });
  await kv.set(KV.sentinels, id, { ...audited, id, triggeredAt });
  delete sentinel.triggerAuditPending;
}

async function unblockLinkedActions(
  kv: StateKV,
  sentinel: Sentinel,
): Promise<number> {
  let unblockedCount = 0;

  for (const actionId of sentinel.linkedActionIds) {
    if (await unblockAction(kv, actionId, "mem::sentinel-unblock", {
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
