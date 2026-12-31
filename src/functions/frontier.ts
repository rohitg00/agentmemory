import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { Action, ActionEdge, Checkpoint, Lease, Sentinel } from "../types.js";
import { actionRequirementMet } from "./actions.js";

export interface FrontierItem {
  action: Action;
  score: number;
  blockers: string[];
  leased: boolean;
}

interface FrontierEdges {
  requirements: ActionEdge[];
  conflicts: string[];
  unlockCount: number;
  spawned: boolean;
}

function indexEdges(edges: ActionEdge[]): Map<string, FrontierEdges> {
  const byAction = new Map<string, FrontierEdges>();
  function forAction(id: string): FrontierEdges {
    let entry = byAction.get(id);
    if (!entry) {
      entry = { requirements: [], conflicts: [], unlockCount: 0, spawned: false };
      byAction.set(id, entry);
    }
    return entry;
  }

  for (const edge of edges) {
    const source = forAction(edge.sourceActionId);
    switch (edge.type) {
      case "requires":
      case "gated_by":
        source.requirements.push(edge);
        break;
      case "conflicts_with":
        source.conflicts.push(edge.targetActionId);
        if (edge.sourceActionId !== edge.targetActionId) {
          forAction(edge.targetActionId).conflicts.push(edge.sourceActionId);
        }
        break;
      case "unlocks":
        source.unlockCount++;
        break;
      case "spawned_by":
        source.spawned = true;
        break;
    }
  }
  return byAction;
}

export function registerFrontierFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::frontier", 
    async (data: {
      project?: string;
      agentId?: string;
      limit?: number;
      includeLeasedByOthers?: boolean;
    }) => {
      const { limit = 20 } = data;
      if (!Number.isInteger(limit) || limit < 1) {
        return { success: false, error: "limit must be a positive integer" };
      }

      const actions = await kv.list<Action>(KV.actions);
      const edges = await kv.list<ActionEdge>(KV.actionEdges);
      const leases = await kv.list<Lease>(KV.leases);
      const checkpoints = await kv.list<Checkpoint>(KV.checkpoints);
      const sentinels = await kv.list<Sentinel>(KV.sentinels);
      const now = Date.now();

      const activeLeaseMap = new Map<string, Lease>();
      for (const lease of leases) {
        if (
          lease.status === "active" &&
          new Date(lease.expiresAt).getTime() > now
        ) {
          activeLeaseMap.set(lease.actionId, lease);
        }
      }

      const checkpointMap = new Map<string, Checkpoint>();
      for (const cp of checkpoints) {
        checkpointMap.set(cp.id, cp);
      }
      const sentinelMap = new Map(sentinels.map((sentinel) => [sentinel.id, sentinel]));

      const actionMap = new Map<string, Action>();
      for (const a of actions) actionMap.set(a.id, a);

      const edgesByAction = indexEdges(edges);
      const frontier: FrontierItem[] = [];

      for (const action of actions) {
        if (action.status === "done" || action.status === "cancelled" || action.status === "blocked") continue;
        if (data.project && action.project !== data.project) continue;

        const actionEdges = edgesByAction.get(action.id);
        const hasUnmetRequirement = actionEdges?.requirements.some((edge) =>
          !actionRequirementMet(edge, actionMap.get(edge.targetActionId),
            checkpointMap.get(edge.targetActionId), sentinelMap.get(edge.targetActionId)),
        );
        if (hasUnmetRequirement) continue;

        const hasActiveConflict = actionEdges?.conflicts.some(
          (otherId) => actionMap.get(otherId)?.status === "active",
        );
        if (hasActiveConflict) continue;

        const lease = activeLeaseMap.get(action.id);
        const leasedByOther =
          lease && data.agentId && lease.agentId !== data.agentId;
        if (leasedByOther && !data.includeLeasedByOthers) continue;

        const score = computeScore(action, actionEdges, now);

        frontier.push({
          action,
          score,
          blockers: [],
          leased: !!lease,
        });
      }

      frontier.sort((a, b) => b.score - a.score);

      return {
        success: true,
        frontier: frontier.slice(0, limit),
        totalActions: actions.length,
        totalUnblocked: frontier.length,
      };
    },
  );

  sdk.registerFunction("mem::next", 
    async (data: { project?: string; agentId?: string }) => {
      const result = await sdk.trigger<
        { project?: string; agentId?: string; limit?: number },
        {
          success: boolean;
          frontier: FrontierItem[];
          totalActions: number;
          totalUnblocked: number;
        }
      >({ function_id: "mem::frontier", payload: {
        project: data.project,
        agentId: data.agentId,
        limit: 1,
      } });

      if (!result.success) {
        return {
          success: false,
          suggestion: null,
          message: "Failed to compute frontier",
          totalActions: 0,
        };
      }
      if (result.frontier.length === 0) {
        return {
          success: true,
          suggestion: null,
          message: "No actionable work found",
          totalActions: result.totalActions || 0,
        };
      }

      const top = result.frontier[0];
      return {
        success: true,
        suggestion: {
          actionId: top.action.id,
          title: top.action.title,
          description: top.action.description,
          priority: top.action.priority,
          score: top.score,
          tags: top.action.tags,
        },
        message: `Suggested: ${top.action.title} (priority ${top.action.priority}, score ${top.score.toFixed(2)})`,
        totalActions: result.totalActions,
        totalUnblocked: result.totalUnblocked,
      };
    },
  );
}

function computeScore(
  action: Action,
  edges: FrontierEdges | undefined,
  now: number,
): number {
  let score = action.priority * 10;

  const ageHours =
    (now - new Date(action.createdAt).getTime()) / (1000 * 60 * 60);
  score += Math.min(ageHours * 0.5, 20);

  score += (edges?.unlockCount ?? 0) * 5;

  if (edges?.spawned) score += 3;

  if (action.status === "active") score += 15;

  return Math.round(score * 100) / 100;
}
