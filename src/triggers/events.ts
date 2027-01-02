import { TriggerAction, type IIIClient } from "iii-sdk";
import type { EnqueueMaintenance, EvictionGuard, Memory, Session } from "../types.js";
import { publicSession } from "../types.js";
import { KV } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { emitLiveEvent } from "../viewer/live-events.js";
import { isReflectEnabled } from "../functions/slots.js";
import {
  detectLlmProviderKind,
  getAgentId,
  getConsolidationCooldownMs,
  isAgentScopeIsolated,
  isConsolidationEnabled,
  isGraphAutoExtractEnabled,
  isGraphExtractionEnabled,
} from "../config.js";
import { logger } from "../logger.js";
import { nameSession } from "../functions/session-title.js";
import { getSummaryTriggerTimeoutMs, summaryRunFingerprint, type SummaryTarget } from "../functions/summary-state.js";
import { noteMemoryChange, noteSessionChange } from "../state/viewer-counts.js";

// Global marker recording when corpus consolidation last ran, used to debounce
// the per-turn session-stop fan-out.
const CONSOLIDATION_MARKER_KEY = "consolidation:lastRun";

async function consolidationDueUnserialized(kv: StateKV): Promise<boolean> {
  const cooldownMs = getConsolidationCooldownMs();
  if (cooldownMs <= 0) return true; // debounce disabled
  const now = Date.now();
  const marker = await kv
    .get<{ at?: number }>(KV.config, CONSOLIDATION_MARKER_KEY)
    .catch(() => null);
  const lastAt = typeof marker?.at === "number" ? marker.at : 0;
  if (now - lastAt < cooldownMs) return false;
  await kv.set(KV.config, CONSOLIDATION_MARKER_KEY, { at: now }).catch(() => {});
  return true;
}

// Concurrent session-stop events would otherwise interleave the marker
// read-check-write above and both pass the cooldown. Serialize the whole
// check through an in-process chain so exactly one concurrent caller wins.
let consolidationCheckChain: Promise<unknown> = Promise.resolve();

function consolidationDue(kv: StateKV): Promise<boolean> {
  const result = consolidationCheckChain.then(() =>
    consolidationDueUnserialized(kv),
  );
  consolidationCheckChain = result.catch(() => false);
  return result;
}

export function registerEventTriggers(sdk: IIIClient, kv: StateKV, enqueue?: EnqueueMaintenance): void {
  sdk.registerFunction("event::session::stopped", async (data: SummaryTarget & { skipConsolidation?: boolean; evictAfter?: EvictionGuard }) => {
    const staleRun = async () => {
      const session = await kv.get<Session>(KV.sessions, data.sessionId);
      return !session || summaryRunFingerprint(session) !== data.expectedRun;
    };
    let expectedRun: string | undefined;
    let summary;
    const queueGraph = Boolean(
      enqueue && isGraphAutoExtractEnabled() && isGraphExtractionEnabled() && detectLlmProviderKind() === "llm",
    );
    if (enqueue) {
      const session = await kv.get<Session>(KV.sessions, data.sessionId);
      if (!session) return { success: false, error: "session_not_found" };
      expectedRun = summaryRunFingerprint(session);
      if (data.expectedRun !== undefined && data.expectedRun !== expectedRun) return { success: false, error: "stale_run" };
      if (queueGraph) await enqueue({ operation: "graph", sessionId: data.sessionId, expectedRun });
      await enqueue({
        operation: "summarize",
        sessionId: data.sessionId,
        expectedRun,
        ...(data.evictAfter ? { evictAfter: data.evictAfter } : {}),
      });
    } else {
      if (data.expectedRun !== undefined && await staleRun()) return { success: false, error: "stale_run" };
      summary = await sdk.trigger<typeof data, { unchanged?: boolean } | undefined>({
        function_id: "mem::summarize",
        payload: data,
        timeoutMs: getSummaryTriggerTimeoutMs(),
      });
      if (summary?.unchanged === true) return summary;
      if (data.expectedRun !== undefined && await staleRun()) return { success: false, error: "stale_run" };
    }
    const fireVoid = (function_id: string, payload: unknown) =>
      sdk
        .trigger({ function_id, payload, action: TriggerAction.Void() })
        .catch((err) =>
          logger.warn(function_id + " trigger failed", {
            sessionId: data.sessionId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    if (isReflectEnabled()) {
      fireVoid("mem::slot-reflect", { sessionId: data.sessionId });
    }
    if (isGraphAutoExtractEnabled()) {
      if (queueGraph) {
        fireVoid("mem::graph-extract", { sessionId: data.sessionId, structuralOnly: true });
      } else fireVoid("mem::graph-extract", { sessionId: data.sessionId });
    }
    try {
      await nameSession(kv, data.sessionId);
    } catch (err) {
      logger.warn("Session naming failed", {
        sessionId: data.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Crystals + lessons consolidation. The stop lifecycle is the single
    // source of truth: event::session::stopped fires for ALL agents (the
    // client-side session-end hook no longer drives consolidation directly).
    // Gated so keyless/zero-LLM users don't fire no-op LLM calls.
    //
    // skipConsolidation suppresses the fan-out when this handler is driven
    // by eviction's stale-session recovery: evict calls session::stopped
    // once per recovered session, then runs ONE final consolidation pass.
    // Without this guard, N recovered sessions launch N concurrent forced
    // full-corpus consolidations plus N crystallizations.
    //
    // Debounce: /session/end is posted by the per-turn Stop hook, so this
    // handler fires on every agent turn. consolidate-pipeline + auto-crystallize
    // are full-corpus LLM work with no internal "nothing changed" guard, so
    // firing them every turn is a cost/latency storm for connected agents.
    // Bound the global corpus consolidation to once per cooldown window.
    if (isConsolidationEnabled() && !data.skipConsolidation) {
      if (await consolidationDue(kv)) {
        if (enqueue && expectedRun) {
          if (detectLlmProviderKind() === "llm") await enqueue({ operation: "skill", sessionId: data.sessionId, expectedRun });
          await enqueue({ operation: "consolidate" });
          await enqueue({ operation: "crystallize" });
        } else {
          fireVoid("mem::consolidate-pipeline", { tier: "all", force: true });
          fireVoid("mem::auto-crystallize", { olderThanDays: 0 });
          if (detectLlmProviderKind() === "llm") {
            fireVoid("mem::skill-extract", { sessionId: data.sessionId });
          }
        }
      }
    }
    // Eviction must keep the source session until a summary actually exists.
    if (enqueue) return { success: !data.skipConsolidation, deferred: true };
    return summary;
  });
  // React to observation count changes and emit a lightweight live event for dashboards/viewer.
  sdk.registerFunction(
    "event::session::observation-count-changed",
    async (payload: {
      key: string;
      event_type: string;
      old_value?: Session;
      new_value?: Session;
    }) => {
      noteSessionChange(payload.old_value, isStateDelete(payload) ? null : payload.new_value);
      if (isOutOfAgentScope(payload.new_value ?? payload.old_value)) {
        return { emitted: false };
      }
      if (isStateDelete(payload)) {
        await sendViewerEvent(sdk, `session-deleted-${payload.key}-${Date.now()}`, "session.deleted", {
          sessionId: payload.key,
        });
        return { emitted: true };
      }
      if (payload.new_value) {
        await sendViewerEvent(sdk, `session-updated-${payload.key}-${Date.now()}`, "session.updated", {
          session: publicSession(payload.new_value),
        });
      }
      const oldCount = payload.old_value?.observationCount ?? 0;
      const newCount = payload.new_value?.observationCount ?? 0;
      if (newCount <= oldCount) return { emitted: Boolean(payload.new_value) };

      await sendViewerEvent(sdk, `session-activity-${payload.key}-${Date.now()}`, "session.activity", {
        sessionId: payload.key,
        observationCount: newCount,
        delta: newCount - oldCount,
        updatedAt: payload.new_value?.updatedAt ?? new Date().toISOString(),
      });

      return { emitted: true };
    },
  );
  sdk.registerTrigger({
    type: "state",
    function_id: "event::session::observation-count-changed",
    config: { scope: KV.sessions },
  });

  sdk.registerFunction(
    "event::memory::changed",
    async (payload: {
      key: string;
      event_type: string;
      old_value?: Memory;
      new_value?: Memory;
    }) => {
      // The state worker can also receive writes from another SDK client.
      kv.noteMemoryChange?.();
      const deleted = isStateDelete(payload);
      noteMemoryChange(payload.old_value, deleted ? null : payload.new_value);
      if (isOutOfAgentScope(payload.new_value ?? payload.old_value)) {
        return { emitted: false };
      }
      const memory = payload.new_value;
      const created = !deleted && !payload.old_value;
      let type = "memory.updated";
      if (deleted) type = "memory.deleted";
      else if (created) type = "memory.created";
      await sendViewerEvent(
        sdk,
        `${type.replace(".", "-")}-${payload.key}-${Date.now()}`,
        type,
        deleted
          ? { memoryId: payload.key, isLatest: payload.old_value?.isLatest }
          : {
              memoryId: payload.key,
              type: memory?.type,
              title: memory?.title,
              isLatest: memory?.isLatest,
              updatedAt: memory?.updatedAt,
              memory,
            },
      );
      return { emitted: true };
    },
  );
  sdk.registerTrigger({
    type: "state",
    function_id: "event::memory::changed",
    config: { scope: KV.memories },
  });
}

export function isStateDelete(payload: { event_type: string; new_value?: unknown }): boolean {
  return payload.event_type === "state:deleted" || !payload.new_value;
}

export function isOutOfAgentScope(record: { agentId?: string } | undefined): boolean {
  return isAgentScopeIsolated() && record?.agentId !== getAgentId();
}

export async function sendViewerEvent(
  _sdk: IIIClient,
  id: string,
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  emitLiveEvent({ id, type, data });
}
