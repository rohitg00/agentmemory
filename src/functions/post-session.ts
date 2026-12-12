import type { IIIClient } from "iii-sdk";
import { TriggerAction } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { CompressedObservation, GraphExtractMark, Memory } from "../types.js";
import { graphExtractCooldownMs, isConsolidationEnabled, detectLlmProviderKind } from "../config.js";
import { isReflectEnabled } from "./slots.js";
import { logger } from "../logger.js";
import { consolidationDue } from "../triggers/events.js";
import { getGraphGeneration } from "../state/graph-generation.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { registerObserverTarget } from "../runtime/observed.js";

const graphStamp = (o: CompressedObservation): string => o.compressedAt ?? o.timestamp;

const fireVoid = (sdk: IIIClient, function_id: string, payload: unknown, sessionId: string) =>
  sdk
    .trigger({ function_id, payload, action: TriggerAction.Void() })
    .catch((err) =>
      logger.warn(function_id + " trigger failed", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );

export function registerPostSessionFunctions(sdk: IIIClient, kv: StateKV): void {
  registerObserverTarget(sdk, "mem::post-session-graph", "input", (data: { sessionId: string }) => withKeyedLock(`obs:${data.sessionId}`, async () => {
    const stored = await kv.get<GraphExtractMark>(KV.graphExtractMarks, data.sessionId);
    const graphGeneration = await getGraphGeneration(kv);
    const marker = stored && (stored.graphGeneration ?? null) === graphGeneration ? stored : null;
    const pending = new Set(stored?.pendingImportIds);
    const cooldownMs = graphExtractCooldownMs();
    if (pending.size === 0 && marker && cooldownMs > 0 && Date.now() - Date.parse(marker.updatedAt) < cooldownMs) {
      return { skipped: "cooldown", updatedAt: marker.updatedAt };
    }
    const checkpoint = Date.parse(marker?.lastObservationTimestamp ?? "");
    const since = Number.isFinite(checkpoint) ? checkpoint : 0;
    const observations = await collectAll<CompressedObservation>(kv, KV.observations(data.sessionId));
    const imported = observations.filter((o) => o.title && pending.has(o.id));
    const fresh = observations.filter((o) => o.title && !pending.has(o.id) && Date.parse(graphStamp(o)) > since);
    let maxTs = since;
    let extracted = 0;
    for (const batch of [fresh, imported]) {
      if (batch.length === 0) continue;
      const result = await sdk.trigger<{ observations: CompressedObservation[] }, { success?: boolean; partial?: boolean; error?: string } | null>({
        function_id: "mem::graph-extract",
        payload: { observations: batch },
      });
      if (result?.success === false || result?.partial === true) return { extracted, error: result.error ?? "graph extraction failed" };
      for (const observation of batch) {
        const timestamp = Date.parse(graphStamp(observation));
        if (Number.isFinite(timestamp)) maxTs = Math.max(maxTs, timestamp);
      }
      extracted += batch.length;
      await kv.set<GraphExtractMark>(KV.graphExtractMarks, data.sessionId, {
        sessionId: data.sessionId,
        lastObservationTimestamp: new Date(maxTs).toISOString(),
        extractedCount: (marker?.extractedCount ?? 0) + extracted,
        updatedAt: new Date().toISOString(),
        graphGeneration,
        ...(batch === fresh && imported.length > 0 ? { pendingImportIds: [...pending] } : {}),
      });
    }
    if (stored && pending.size > 0 && extracted === 0) {
      const { pendingImportIds, ...current } = stored;
      await kv.set(KV.graphExtractMarks, data.sessionId, current);
    }
    return { extracted };
  }));

  registerObserverTarget(sdk, "mem::post-session-reflect", "input", async (data: { sessionId: string }) => {
    if (!isReflectEnabled()) return { skipped: "reflect_disabled" };
    return sdk.trigger({ function_id: "mem::slot-reflect", payload: { sessionId: data.sessionId } });
  });

  registerObserverTarget(sdk, "mem::post-session-consolidate", "input", async (data: { sessionId: string; skipConsolidation?: boolean }) => {
    if (!isConsolidationEnabled()) return { skipped: "consolidation_disabled" };
    if (!(await consolidationDue(kv))) return { skipped: "debounced" };
    fireVoid(sdk, "mem::consolidate-pipeline", { tier: "all", force: true }, data.sessionId);
    fireVoid(sdk, "mem::auto-crystallize", { olderThanDays: 0 }, data.sessionId);
    if (detectLlmProviderKind() === "llm") {
      fireVoid(sdk, "mem::skill-extract", { sessionId: data.sessionId }, data.sessionId);
    }
    return { fired: true };
  });

  registerObserverTarget(sdk, "mem::post-remember-graph", "output", async (data: { success?: boolean; memory?: Memory }) => {
    const memory = data?.memory;
    if (!data?.success || !memory) return { skipped: "no_memory" };
    const content = memory.content ?? "";
    const observation = {
      id: memory.id,
      title: memory.title || content.slice(0, 120) || memory.type,
      narrative: content,
      type: "compressed_observation",
      timestamp: memory.createdAt,
      sessionId: `memory:${memory.id}`,
      hookType: "remember",
      concepts: memory.concepts ?? [],
      files: memory.files ?? [],
    } as unknown as CompressedObservation;
    return sdk.trigger({ function_id: "mem::graph-extract", payload: { observations: [observation] } });
  });
}
