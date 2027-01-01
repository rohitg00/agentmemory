import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV, generateId } from "../state/schema.js";
import { afterKeyedLock, withKeyedLock, withKeyedLocks } from "../state/keyed-mutex.js";
import { pageAfterCursor, sortByKeyDesc } from "../state/list-query.js";
import type { Action, ActionEdge, Checkpoint, Sentinel } from "../types.js";
import { recordAudit } from "./audit.js";

export function registerActionsFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::action-create", 
    async (data: {
      title: string;
      description?: string;
      priority?: number;
      createdBy?: string;
      project?: string;
      tags?: string[];
      parentId?: string;
      sourceObservationIds?: string[];
      sourceMemoryIds?: string[];
      edges?: Array<{ type: string; targetActionId: string }>;
    }) => {
      if (!data.title || typeof data.title !== "string") {
        return { success: false, error: "title is required" };
      }

      return withKeyedLock("mem:actions", async () => {
        const now = new Date().toISOString();
        const action: Action = {
          id: generateId("act"),
          title: data.title.trim(),
          description: (data.description || "").trim(),
          status: "pending",
          priority: Math.max(1, Math.min(10, data.priority || 5)),
          createdAt: now,
          updatedAt: now,
          createdBy: data.createdBy || "unknown",
          project: data.project,
          tags: data.tags || [],
          sourceObservationIds: data.sourceObservationIds || [],
          sourceMemoryIds: data.sourceMemoryIds || [],
          parentId: data.parentId,
        };

        if (data.parentId) {
          const parent = await kv.get<Action>(KV.actions, data.parentId);
          if (!parent) {
            return { success: false, error: "parent action not found" };
          }
        }

        const validEdgeTypes = [
          "requires",
          "unlocks",
          "spawned_by",
          "gated_by",
          "conflicts_with",
        ];
        const pendingEdges: ActionEdge[] = [];
        if (data.edges && Array.isArray(data.edges)) {
          for (const e of data.edges) {
            if (!validEdgeTypes.includes(e.type)) {
              return { success: false, error: `invalid edge type: ${e.type}` };
            }
            const targetAction = await kv.get<Action>(KV.actions, e.targetActionId);
            if (!targetAction) {
              return { success: false, error: `target action not found: ${e.targetActionId}` };
            }
            pendingEdges.push({
              id: generateId("ae"),
              type: e.type as ActionEdge["type"],
              sourceActionId: action.id,
              targetActionId: e.targetActionId,
              createdAt: now,
            });
          }
        }

        const readinessEdges = pendingEdges.filter(
          (edge) => edge.type === "requires" || edge.type === "gated_by",
        );
        const lockIds = [action.id, ...readinessEdges.map((edge) => edge.targetActionId)];

        return withKeyedLocks(lockIds.map((id) => `mem:action:${id}`), async () => {
          if (
            readinessEdges.some((edge) => edge.type === "requires") &&
            !(await actionRequirementsMet(kv, readinessEdges))
          ) {
            action.status = "blocked";
          }

          await kv.set(KV.actions, action.id, action);
          await recordAudit(kv, "action_create", "mem::action-create", [action.id], {
            actor: data.createdBy || "unknown",
            action,
            edges: pendingEdges,
          });

          for (const edge of pendingEdges) {
            await kv.set(KV.actionEdges, edge.id, edge);
          }

          return { success: true, action, edges: pendingEdges };
        });
      });
    },
  );

  sdk.registerFunction("mem::action-update", 
    async (data: {
      actionId: string;
      status?: Action["status"];
      title?: string;
      description?: string;
      priority?: number;
      assignedTo?: string;
      result?: string;
      tags?: string[];
    }) => {
      if (!data.actionId) {
        return { success: false, error: "actionId is required" };
      }
      const validStatuses: Action["status"][] = ["pending", "active", "done", "blocked", "cancelled"];
      if (data.status !== undefined && !validStatuses.includes(data.status)) {
        return { success: false, error: `invalid action status: ${data.status}. Must be one of: ${validStatuses.join(", ")}` };
      }

      const lock = `mem:action:${data.actionId}`;
      return withKeyedLock(lock, async () => {
        const action = await kv.get<Action>(KV.actions, data.actionId);
        if (!action) {
          return { success: false, error: "action not found" };
        }
        const before = { ...action };

        if (data.status !== undefined) action.status = data.status;
        if (data.title !== undefined) action.title = data.title.trim();
        if (data.description !== undefined)
          action.description = data.description.trim();
        if (data.priority !== undefined)
          action.priority = Math.max(1, Math.min(10, data.priority));
        if (data.assignedTo !== undefined) action.assignedTo = data.assignedTo;
        if (data.result !== undefined) action.result = data.result;
        if (data.tags !== undefined) action.tags = data.tags;
        action.updatedAt = new Date().toISOString();

        await kv.set(KV.actions, action.id, action);
        await recordAudit(kv, "action_update", "mem::action-update", [action.id], {
          actor: data.assignedTo || "unknown",
          before,
          after: action,
        });

        if (data.status === "done") {
          afterKeyedLock(lock, () => propagateCompletion(kv, action.id, "mem::action-update"));
        }

        return { success: true, action };
      });
    },
  );

  sdk.registerFunction("mem::action-edge-create", 
    async (data: {
      sourceActionId: string;
      targetActionId: string;
      type: string;
      metadata?: Record<string, unknown>;
    }) => {
      if (!data.sourceActionId || !data.targetActionId || !data.type) {
        return {
          success: false,
          error: "sourceActionId, targetActionId, and type are required",
        };
      }

      const validTypes = [
        "requires",
        "unlocks",
        "spawned_by",
        "gated_by",
        "conflicts_with",
      ];
      if (!validTypes.includes(data.type)) {
        return {
          success: false,
          error: `type must be one of: ${validTypes.join(", ")}`,
        };
      }

      if (data.sourceActionId === data.targetActionId) {
        return { success: false, error: "sourceActionId and targetActionId must be different" };
      }

      const sourceAction = await kv.get<Action>(KV.actions, data.sourceActionId);
      if (!sourceAction) {
        return { success: false, error: "source action not found" };
      }
      const targetAction = await kv.get<Action>(KV.actions, data.targetActionId);
      if (!targetAction) {
        return { success: false, error: "target action not found" };
      }

      const edge: ActionEdge = {
        id: generateId("ae"),
        type: data.type as ActionEdge["type"],
        sourceActionId: data.sourceActionId,
        targetActionId: data.targetActionId,
        createdAt: new Date().toISOString(),
        metadata: data.metadata,
      };

      await withKeyedLock(`mem:action:${edge.sourceActionId}`, () =>
        kv.set(KV.actionEdges, edge.id, edge),
      );
      await recordAudit(kv, "action_create", "mem::action-edge-create", [edge.id], {
        actor: "unknown",
        edge,
      });
      return { success: true, edge };
    },
  );

  sdk.registerFunction("mem::action-list", 
    async (data: {
      status?: string;
      project?: string;
      parentId?: string;
      tags?: string[];
      limit?: number;
      cursor?: string;
    }) => {
      let actions = await kv.list<Action>(KV.actions);

      if (data.status) {
        actions = actions.filter((a) => a.status === data.status);
      }
      if (data.project) {
        actions = actions.filter((a) => a.project === data.project);
      }
      if (data.parentId) {
        actions = actions.filter((a) => a.parentId === data.parentId);
      }
      if (data.tags && data.tags.length > 0) {
        actions = actions.filter((a) =>
          data.tags!.some((t) => a.tags.includes(t)),
        );
      }

      const actionSortKey = (action: Action) => action.updatedAt || action.createdAt || "";
      sortByKeyDesc(actions, actionSortKey, (action) => action.id);

      const limit = Math.max(1, data.limit || 50);
      const paged = pageAfterCursor(
        actions,
        actionSortKey,
        (action) => action.id,
        data.cursor,
        limit,
      );
      return { success: true, actions: paged.page, nextCursor: paged.nextCursor };
    },
  );

  sdk.registerFunction("mem::action-get", 
    async (data: { actionId: string }) => {
      if (!data.actionId) {
        return { success: false, error: "actionId is required" };
      }
      const action = await kv.get<Action>(KV.actions, data.actionId);
      if (!action) {
        return { success: false, error: "action not found" };
      }

      const allEdges = await kv.list<ActionEdge>(KV.actionEdges);
      const edges = allEdges.filter(
        (e) =>
          e.sourceActionId === data.actionId ||
          e.targetActionId === data.actionId,
      );

      const children = (await kv.list<Action>(KV.actions)).filter(
        (a) => a.parentId === data.actionId,
      );

      return { success: true, action, edges, children };
    },
  );
}

export async function propagateCompletion(
  kv: StateKV,
  completedActionId: string,
  functionId: string,
): Promise<void> {
  const allEdges = await kv.list<ActionEdge>(KV.actionEdges);
  const candidateIds = new Set(allEdges
    .filter((e) => e.targetActionId === completedActionId &&
      (e.type === "requires" || e.type === "unlocks" || e.type === "gated_by"))
    .map((e) => e.sourceActionId));

  for (const candidateId of candidateIds) {
    await unblockAction(kv, candidateId, functionId, { completedActionId }, completedActionId);
  }
}

export async function withReadinessLock<T>(
  kv: StateKV,
  actionId: string,
  run: (edges: ActionEdge[]) => Promise<T>,
  completedActionId?: string,
): Promise<T> {
  const readEdges = async () => (await kv.list<ActionEdge>(KV.actionEdges)).filter(
    (edge) => edge.sourceActionId === actionId &&
      (edge.type === "requires" || edge.type === "gated_by"),
  );
  const retry = Symbol();
  let edges = await readEdges();
  for (;;) {
    const ids = new Set([actionId, ...edges.map((edge) => edge.targetActionId)]);
    if (completedActionId) ids.add(completedActionId);
    const result = await withKeyedLocks([...ids].map((id) => `mem:action:${id}`), async () => {
      edges = await readEdges();
      if (edges.some((edge) => !ids.has(edge.targetActionId))) return retry;
      return run(edges);
    });
    if (result !== retry) return result;
  }
}

export function actionRequirementMet(
  edge: ActionEdge,
  action?: Action | null,
  checkpoint?: Checkpoint | null,
  sentinel?: Sentinel | null,
): boolean {
  if (edge.type === "gated_by") {
    if (checkpoint) return checkpoint.status === "passed";
    if (sentinel) return sentinel.status === "triggered";
  }
  return action?.status === "done";
}

export async function actionRequirementsMet(kv: StateKV, edges: ActionEdge[]): Promise<boolean> {
  for (const edge of edges) {
    const id = edge.targetActionId;
    if (edge.type === "gated_by") {
      const checkpoint = await kv.get<Checkpoint>(KV.checkpoints, id);
      const sentinel = checkpoint ? null : await kv.get<Sentinel>(KV.sentinels, id);
      if (checkpoint || sentinel) {
        if (!actionRequirementMet(edge, null, checkpoint, sentinel)) return false;
        continue;
      }
    }
    const prerequisite = await kv.get<Action>(KV.actions, id);
    if (!actionRequirementMet(edge, prerequisite)) return false;
  }
  return true;
}

export function unblockAction(
  kv: StateKV,
  actionId: string,
  functionId: string,
  details: Record<string, unknown>,
  completedActionId?: string,
): Promise<boolean> {
  return withReadinessLock(kv, actionId, async (edges) => {
    const action = await kv.get<Action>(KV.actions, actionId);
    if (action?.status !== "blocked") return false;
    if (completedActionId) {
      const completed = await kv.get<Action>(KV.actions, completedActionId);
      if (completed?.status !== "done") return false;
    }
    if (!(await actionRequirementsMet(kv, edges))) return false;

    await kv.set<Action>(KV.actions, action.id, {
      ...action, status: "pending", updatedAt: new Date().toISOString(),
    });
    try {
      await recordAudit(kv, "action_update", functionId, [action.id], {
        action: "unblock",
        previousStatus: "blocked",
        newStatus: "pending",
        ...details,
      });
    } catch (error) {
      await kv.set(KV.actions, action.id, action);
      throw error;
    }
    return true;
  }, completedActionId);
}
