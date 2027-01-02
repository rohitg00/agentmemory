import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV, generateId } from "../state/schema.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import type { Action, ActionEdge, Checkpoint } from "../types.js";
import { unblockAction } from "./actions.js";
import { recordAudit } from "./audit.js";

export function registerCheckpointsFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::checkpoint-create", 
    async (data: {
      name: string;
      description?: string;
      type?: Checkpoint["type"];
      linkedActionIds?: string[];
      expiresInMs?: number;
    }) => {
      if (!data.name) {
        return { success: false, error: "name is required" };
      }

      const validTypes: Checkpoint["type"][] = ["ci", "approval", "deploy", "external", "timer"];
      if (data.type && !validTypes.includes(data.type)) {
        return { success: false, error: `invalid checkpoint type: ${data.type}. Must be one of: ${validTypes.join(", ")}` };
      }

      const now = new Date();
      const expiry = data.expiresInMs ? new Date(now.getTime() + data.expiresInMs) : undefined;
      if (expiry && !Number.isFinite(expiry.getTime())) {
        return { success: false, error: "expiresInMs exceeds the supported date range" };
      }
      const checkpoint: Checkpoint = {
        id: generateId("ckpt"),
        name: data.name.trim(),
        description: (data.description || "").trim(),
        status: "pending",
        type: data.type || "external",
        createdAt: now.toISOString(),
        linkedActionIds: data.linkedActionIds || [],
        expiresAt: expiry?.toISOString(),
      };

      if (data.linkedActionIds && data.linkedActionIds.length > 0) {
        for (const actionId of data.linkedActionIds) {
          const action = await kv.get<Action>(KV.actions, actionId);
          if (!action) {
            return { success: false, error: `linked action not found: ${actionId}` };
          }
        }
      }

      await kv.set(KV.checkpoints, checkpoint.id, checkpoint);
      await recordAudit(kv, "checkpoint_resolve", "mem::checkpoint-create", [checkpoint.id], {
        action: "create",
        type: checkpoint.type,
        name: checkpoint.name,
      });

      if (data.linkedActionIds && data.linkedActionIds.length > 0) {
        for (const actionId of data.linkedActionIds) {
          const edge: ActionEdge = {
            id: generateId("ae"),
            type: "gated_by",
            sourceActionId: actionId,
            targetActionId: checkpoint.id,
            createdAt: now.toISOString(),
          };
          await withKeyedLock(`mem:action:${actionId}`, async () => {
            await kv.set(KV.actionEdges, edge.id, edge);
            const action = await kv.get<Action>(KV.actions, actionId);
            if (action?.status === "pending") {
              action.status = "blocked";
              action.updatedAt = now.toISOString();
              await kv.set(KV.actions, action.id, action);
              await recordAudit(kv, "action_update", "mem::checkpoint-create", [action.id], {
                action: "status-change",
                previousStatus: "pending",
                newStatus: action.status,
                checkpointId: checkpoint.id,
              });
            }
          });
        }
      }

      return { success: true, checkpoint };
    },
  );

  sdk.registerFunction("mem::checkpoint-resolve", 
    async (data: {
      checkpointId: string;
      status: "passed" | "failed";
      resolvedBy?: string;
      result?: unknown;
    }) => {
      if (!data.checkpointId || !data.status) {
        return {
          success: false,
          error: "checkpointId and status are required",
        };
      }
      if (data.status !== "passed" && data.status !== "failed") {
        return { success: false, error: `invalid checkpoint status: ${data.status}. Must be one of: passed, failed` };
      }

      return withKeyedLock(
        `mem:checkpoint:${data.checkpointId}`,
        async () => {
          const checkpoint = await kv.get<Checkpoint>(
            KV.checkpoints,
            data.checkpointId,
          );
          if (!checkpoint) {
            return { success: false, error: "checkpoint not found" };
          }
          if (checkpoint.status === "passed" && data.status === "passed" && checkpoint.unblockingPending) {
            if (checkpoint.resolutionAuditPending) await auditCheckpointResolution(kv, checkpoint);
            const unblockedCount = await finishCheckpointUnblocking(kv, checkpoint);
            return { success: true, checkpoint, unblockedCount };
          }
          if (checkpoint.status !== "pending") {
            if (checkpoint.status === "expired") await auditCheckpointExpiration(kv, checkpoint);
            return {
              success: false,
              error: `checkpoint already ${checkpoint.status}`,
            };
          }

          const now = new Date();
          if (isCheckpointDue(checkpoint, now.getTime())) {
            await expireCheckpoint(kv, checkpoint, now, "mem::checkpoint-resolve");
            return { success: false, error: "checkpoint already expired" };
          }

          checkpoint.status = data.status;
          checkpoint.resolvedAt = now.toISOString();
          checkpoint.resolvedBy = data.resolvedBy;
          checkpoint.result = data.result;
          if (checkpoint.status === "passed" && checkpoint.linkedActionIds.length > 0) {
            checkpoint.unblockingPending = true;
            checkpoint.resolutionAuditPending = true;
          }

          await kv.set(KV.checkpoints, checkpoint.id, checkpoint);
          await auditCheckpointResolution(kv, checkpoint);

          const unblockedCount = checkpoint.unblockingPending ? await finishCheckpointUnblocking(kv, checkpoint) : 0;

          return { success: true, checkpoint, unblockedCount };
        },
      );
    },
  );

  sdk.registerFunction("mem::checkpoint-list", 
    async (data: { status?: string; type?: string }) => {
      let checkpoints = await kv.list<Checkpoint>(KV.checkpoints);

      if (data.status) {
        checkpoints = checkpoints.filter((c) => c.status === data.status);
      }
      if (data.type) {
        checkpoints = checkpoints.filter((c) => c.type === data.type);
      }

      checkpoints.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );

      return { success: true, checkpoints };
    },
  );

  sdk.registerFunction("mem::checkpoint-expire", 
    async () => {
      const checkpoints = await kv.list<Checkpoint>(KV.checkpoints);
      const now = Date.now();
      let expired = 0;

      for (const cp of checkpoints) {
        if (
          (cp.status === "pending" && isCheckpointDue(cp, now)) ||
          (cp.status === "expired" && cp.expirationAuditPending)
        ) {
          const didExpire = await withKeyedLock(
            `mem:checkpoint:${cp.id}`,
            async () => {
              const fresh = await kv.get<Checkpoint>(KV.checkpoints, cp.id);
              if (!fresh) return false;
              if (fresh.status === "expired") await auditCheckpointExpiration(kv, fresh);
              if (fresh.status !== "pending" || !isCheckpointDue(fresh, now)) return false;
              await expireCheckpoint(kv, fresh, new Date(), "mem::checkpoint-expire");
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

function isCheckpointDue(checkpoint: Checkpoint, now: number): boolean {
  return !!checkpoint.expiresAt && new Date(checkpoint.expiresAt).getTime() <= now;
}

async function expireCheckpoint(
  kv: StateKV,
  checkpoint: Checkpoint,
  now: Date,
  functionId: NonNullable<Checkpoint["expirationAuditPending"]>,
): Promise<void> {
  const expired: Checkpoint = {
    ...checkpoint,
    status: "expired",
    resolvedAt: now.toISOString(),
    expirationAuditPending: functionId,
  };
  await kv.set(KV.checkpoints, expired.id, expired);
  await auditCheckpointExpiration(kv, expired);
}

async function auditCheckpointExpiration(kv: StateKV, checkpoint: Checkpoint): Promise<void> {
  const { expirationAuditPending, ...audited } = checkpoint;
  const { id, resolvedAt } = audited;
  if (!expirationAuditPending || !resolvedAt) return;
  await recordAudit(kv, "checkpoint_resolve", expirationAuditPending, [id], {
    action: "expire",
    previousStatus: "pending",
    newStatus: "expired",
  }, undefined, undefined, { id: `aud_expire_${id}`, timestamp: resolvedAt });
  await kv.set(KV.checkpoints, id, audited);
}

async function auditCheckpointResolution(kv: StateKV, checkpoint: Checkpoint): Promise<void> {
  const { id, resolvedAt, resolvedBy, result, status, resolutionAuditPending } = checkpoint;
  await recordAudit(kv, "checkpoint_resolve", "mem::checkpoint-resolve", [id], {
    action: "resolve",
    resolvedBy,
    result,
    newStatus: status,
  }, undefined, undefined, resolutionAuditPending && resolvedAt ? { id: `aud_resolve_${id}`, timestamp: resolvedAt } : undefined);
  if (resolutionAuditPending) {
    const { resolutionAuditPending, ...audited } = checkpoint;
    await kv.set(KV.checkpoints, id, audited);
    delete checkpoint.resolutionAuditPending;
  }
}

async function finishCheckpointUnblocking(kv: StateKV, checkpoint: Checkpoint): Promise<number> {
  let unblockedCount = 0;
  for (const actionId of checkpoint.linkedActionIds) {
    if (await unblockAction(kv, actionId, "mem::checkpoint-resolve", {
      checkpointId: checkpoint.id,
    })) unblockedCount++;
  }
  const { unblockingPending, ...finished } = checkpoint;
  await kv.set(KV.checkpoints, checkpoint.id, finished);
  delete checkpoint.unblockingPending;
  return unblockedCount;
}
