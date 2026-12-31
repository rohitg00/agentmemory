import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV, generateId } from "../state/schema.js";
import { afterKeyedLock, withKeyedLock } from "../state/keyed-mutex.js";
import type { Action, Lease } from "../types.js";
import { actionRequirementsMet, propagateCompletion, withReadinessLock } from "./actions.js";
import { recordAudit } from "./audit.js";

const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;
const MAX_LEASE_TTL_MS = 60 * 60 * 1000;

function scheduleLeaseCompletion(kv: StateKV, lock: string, lease: Lease): void {
  afterKeyedLock(lock, async () => {
    await propagateCompletion(kv, lease.actionId, "mem::lease-release");
    await withKeyedLock(lock, async () => {
      const current = await kv.get<Lease>(KV.leases, lease.id);
      if (!current?.completionPending) return;
      const { completionPending, ...released } = current;
      await kv.set(KV.leases, lease.id, released);
    });
  });
}

async function saveReleasedAction(kv: StateKV, action: Action, lease: Lease, result?: string): Promise<void> {
  const { agentId, actionId } = lease;
  const timestamp = lease.completionPending?.actionAuditAt;
  const after: Action = {
    ...action,
    status: result ? "done" : "pending",
    ...(result ? { result } : {}),
    assignedTo: undefined,
    updatedAt: timestamp ?? new Date().toISOString(),
  };
  await kv.set(KV.actions, action.id, after);
  try {
    await recordAudit(kv, "action_update", "mem::lease-release", [actionId], {
      before: action,
      after,
      agentId,
    }, undefined, undefined, timestamp ? { id: `aud_action_release_${lease.id}`, timestamp } : undefined);
  } catch (error) {
    if (lease.completionPending) await kv.set(KV.actions, action.id, action);
    throw error;
  }
}

async function auditLeaseRelease(kv: StateKV, lease: Lease): Promise<void> {
  const timestamp = lease.completionPending?.releaseAuditAt;
  await recordAudit(kv, "lease_release", "mem::lease-release", [lease.id], {
    actionId: lease.actionId,
    agentId: lease.agentId,
    status: "released",
  }, undefined, undefined, timestamp ? { id: `aud_release_${lease.id}`, timestamp } : undefined);
  if (timestamp && lease.completionPending) {
    const { releaseAuditAt, ...completionPending } = lease.completionPending;
    await kv.set(KV.leases, lease.id, { ...lease, completionPending });
    lease.completionPending = completionPending;
  }
}

export function registerLeasesFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::lease-acquire", 
    async (data: { actionId: string; agentId: string; ttlMs?: number }) => {
      if (!data.actionId || !data.agentId) {
        return { success: false, error: "actionId and agentId are required" };
      }

      const rawTtl = typeof data.ttlMs === "number" && Number.isFinite(data.ttlMs) && data.ttlMs > 0
        ? data.ttlMs
        : DEFAULT_LEASE_TTL_MS;
      const ttl = Math.min(rawTtl, MAX_LEASE_TTL_MS);

      return withReadinessLock(kv, data.actionId, async (edges) => {
        const action = await kv.get<Action>(KV.actions, data.actionId);
        if (!action) {
          return { success: false, error: "action not found" };
        }
        if (action.status === "done" || action.status === "cancelled") {
          return { success: false, error: "action already completed" };
        }
        if (action.status === "blocked") {
          return { success: false, error: "action is blocked" };
        }

        const existingLeases = await kv.list<Lease>(KV.leases);
        const activeLease = existingLeases.find(
          (l) =>
            l.actionId === data.actionId &&
            l.status === "active" &&
            new Date(l.expiresAt).getTime() > Date.now(),
        );

        if (activeLease) {
          if (activeLease.agentId === data.agentId) {
            return {
              success: true,
              lease: activeLease,
              renewed: false,
              message: "Already holding this lease",
            };
          }
          return {
            success: false,
            error: "action already leased",
            heldBy: activeLease.agentId,
            expiresAt: activeLease.expiresAt,
          };
        }

        if (!(await actionRequirementsMet(kv, edges))) {
          return { success: false, error: "action is blocked" };
        }

        const now = new Date();
        const lease: Lease = {
          id: generateId("lse"),
          actionId: data.actionId,
          agentId: data.agentId,
          acquiredAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + ttl).toISOString(),
          status: "active",
        };

        await kv.set(KV.leases, lease.id, lease);
        await recordAudit(kv, "lease_acquire", "mem::lease-acquire", [lease.id], {
          actionId: data.actionId,
          agentId: data.agentId,
          expiresAt: lease.expiresAt,
        });

        const before = { ...action };
        action.status = "active";
        action.assignedTo = data.agentId;
        action.updatedAt = now.toISOString();
        await kv.set(KV.actions, action.id, action);
        await recordAudit(kv, "action_update", "mem::lease-acquire", [action.id], {
          before,
          after: action,
        });

        return { success: true, lease, renewed: false };
      });
    },
  );

  sdk.registerFunction("mem::lease-release", 
    async (data: { actionId: string; agentId: string; result?: string; leaseId?: string }) => {
      if (!data.actionId || !data.agentId) {
        return { success: false, error: "actionId and agentId are required" };
      }
      if (data.leaseId !== undefined && (typeof data.leaseId !== "string" || !data.leaseId)) {
        return { success: false, error: "leaseId must be a non-empty string" };
      }
      if (data.result !== undefined && typeof data.result !== "string") {
        return { success: false, error: "result must be a string" };
      }

      const lock = `mem:action:${data.actionId}`;
      return withKeyedLock(lock, async () => {
        const actionLeases = (await kv.list<Lease>(KV.leases)).filter((lease) =>
          lease.actionId === data.actionId,
        );
        const leases = actionLeases.filter((lease) =>
          lease.agentId === data.agentId && (data.leaseId === undefined || lease.id === data.leaseId),
        );
        const activeLease = leases.find(
          (l) =>
            l.status === "active" &&
            new Date(l.expiresAt).getTime() > Date.now(),
        );
        const pendingLease = data.result
          ? leases.find((l) => l.status === "released" && l.completionPending?.result === data.result)
          : undefined;

        if (activeLease && pendingLease) {
          return { success: false, error: "leaseId is required to distinguish this release from a retry" };
        }
        const action = await kv.get<Action>(KV.actions, data.actionId);
        if (!activeLease) {
          if (pendingLease && action) {
            const canFinishAction = action.status === "active" && action.assignedTo === pendingLease.agentId &&
                !actionLeases.some((lease) => lease.id !== pendingLease.id &&
                  (lease.status === "active" || lease.acquiredAt >= pendingLease.acquiredAt));
            if (!canFinishAction && action.status !== "done") {
              return { success: false, error: "no active lease found for this agent" };
            }
            if (pendingLease.completionPending?.releaseAuditAt) await auditLeaseRelease(kv, pendingLease);
            if (canFinishAction) {
              await saveReleasedAction(kv, action, pendingLease, data.result);
            }
            scheduleLeaseCompletion(kv, lock, pendingLease);
            return { success: true, released: true };
          }
          return { success: false, error: "no active lease found for this agent" };
        }

        const assigned = action?.status === "active" && action.assignedTo === data.agentId;
        const timestamp = new Date().toISOString();
        const releasedLease: Lease = {
          ...activeLease,
          status: "released",
          ...(assigned && data.result
            ? { completionPending: { result: data.result, releaseAuditAt: timestamp, actionAuditAt: timestamp } }
            : {}),
        };
        await kv.set(KV.leases, releasedLease.id, releasedLease);
        await auditLeaseRelease(kv, releasedLease);

        if (assigned) {
          await saveReleasedAction(kv, action, releasedLease, data.result);
          if (releasedLease.completionPending) {
            scheduleLeaseCompletion(kv, lock, releasedLease);
          }
        }

        return { success: true, released: true };
      });
    },
  );

  sdk.registerFunction("mem::lease-renew", 
    async (data: { actionId: string; agentId: string; ttlMs?: number }) => {
      if (!data.actionId || !data.agentId) {
        return { success: false, error: "actionId and agentId are required" };
      }

      const rawTtl = typeof data.ttlMs === "number" && Number.isFinite(data.ttlMs) && data.ttlMs > 0
        ? data.ttlMs
        : DEFAULT_LEASE_TTL_MS;
      const ttl = Math.min(rawTtl, MAX_LEASE_TTL_MS);

      return withKeyedLock(`mem:action:${data.actionId}`, async () => {
        const leases = await kv.list<Lease>(KV.leases);
        const activeLease = leases.find(
          (l) =>
            l.actionId === data.actionId &&
            l.agentId === data.agentId &&
            l.status === "active" &&
            new Date(l.expiresAt).getTime() > Date.now(),
        );

        if (!activeLease) {
          return { success: false, error: "no active (non-expired) lease to renew" };
        }

        const now = new Date();
        const base = Math.max(now.getTime(), new Date(activeLease.expiresAt).getTime());
        const beforeLease = { ...activeLease };
        activeLease.expiresAt = new Date(base + ttl).toISOString();
        activeLease.renewedAt = now.toISOString();
        await kv.set(KV.leases, activeLease.id, activeLease);
        await recordAudit(kv, "lease_renew", "mem::lease-renew", [activeLease.id], {
          actionId: data.actionId,
          agentId: data.agentId,
          before: beforeLease,
          after: activeLease,
        });

        return { success: true, lease: activeLease };
      });
    },
  );

  sdk.registerFunction("mem::lease-cleanup", 
    async () => {
      const leases = await kv.list<Lease>(KV.leases);
      const now = Date.now();
      let expired = 0;

      for (const lease of leases) {
        if (
          lease.status === "active" &&
          new Date(lease.expiresAt).getTime() <= now
        ) {
          const didExpire = await withKeyedLock(
            `mem:action:${lease.actionId}`,
            async () => {
              const currentLease = await kv.get<Lease>(KV.leases, lease.id);
              if (
                !currentLease ||
                currentLease.status !== "active" ||
                new Date(currentLease.expiresAt).getTime() > Date.now()
              ) {
                return false;
              }
              currentLease.status = "expired";
              await kv.set(KV.leases, currentLease.id, currentLease);
              await recordAudit(kv, "lease_release", "mem::lease-cleanup", [currentLease.id], {
                action: "expire",
                actionId: currentLease.actionId,
                agentId: currentLease.agentId,
              });

              const action = await kv.get<Action>(KV.actions, currentLease.actionId);
              if (
                !action ||
                action.status !== "active" ||
                action.assignedTo !== currentLease.agentId
              ) {
                return true;
              }

              const otherActiveLease = (await kv.list<Lease>(KV.leases)).some(
                (l) =>
                  l.id !== currentLease.id &&
                  l.actionId === currentLease.actionId &&
                  l.status === "active" &&
                  new Date(l.expiresAt).getTime() > Date.now(),
              );
              if (!otherActiveLease) {
                action.status = "pending";
                action.assignedTo = undefined;
                action.updatedAt = new Date().toISOString();
                await kv.set(KV.actions, action.id, action);
                await recordAudit(kv, "action_update", "mem::lease-cleanup", [action.id], {
                  action: "status-change",
                  newStatus: action.status,
                  actionId: action.id,
                });
              }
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
