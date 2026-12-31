import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { lookupObservationSession } from "../state/obs-index.js";
import { KV, generateId } from "../state/schema.js";
import type { Facet, Lesson } from "../types.js";
import type { ParsedFacet } from "../mcp/remember-arguments.js";
import { logger } from "../logger.js";

interface TargetLiveness {
  observation: boolean;
  record: boolean;
}

function checksObservation(id: string, targetType?: string): boolean {
  return targetType === "observation" || id.startsWith("obs_");
}

async function targetLiveness(kv: StateKV, id: string, observationTarget = checksObservation(id)): Promise<TargetLiveness> {
  let observation = false;
  if (observationTarget) {
    const sessionId = await lookupObservationSession(kv, id);
    observation = !!sessionId && !!(await kv.get(KV.observations(sessionId), id));
  }
  if (id.startsWith("lsn_") || id.startsWith("lesson_")) {
    const lesson = await kv.get<Lesson>(KV.lessons, id);
    if (lesson && !lesson.deleted) return { observation, record: true };
  }
  const [mem, sem] = await Promise.all([
    kv.get(KV.memories, id),
    kv.get(KV.semantic, id),
  ]);
  return { observation, record: !!(mem || sem) };
}

function facetTargetLive(facet: Facet, liveness: TargetLiveness | undefined): boolean {
  if (!liveness) return false;
  if (facet.targetType === "observation") return liveness.observation;
  return liveness.record || liveness.observation;
}

export async function deleteFacetsForTargets(
  kv: StateKV,
  targetIds: Iterable<string>,
  options?: { targetTypes?: readonly string[]; facets?: readonly Facet[] },
): Promise<void> {
  const ids = new Set(targetIds);
  ids.delete("");
  if (ids.size === 0) return;
  const targetTypes = new Set(options?.targetTypes ?? ["memory"]);
  try {
    const live = new Map<string, TargetLiveness>();
    await Promise.all(
      [...ids].map(async (id) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            live.set(id, await targetLiveness(kv, id, targetTypes.has("observation") || checksObservation(id)));
            return;
          } catch {
            if (attempt === 1) {
              live.set(id, { observation: true, record: true });
              logger.warn("Facet cleanup skipped unverifiable target", {
                targetId: id,
              });
            }
          }
        }
      }),
    );
    const all = options?.facets ?? (await kv.list<Facet>(KV.facets));
    const matches = all.filter(
      (f) =>
        ids.has(f.targetId) &&
        targetTypes.has(f.targetType) &&
        !facetTargetLive(f, live.get(f.targetId)),
    );
    await Promise.all(matches.map((f) => kv.delete(KV.facets, f.id)));
  } catch (err) {
    logger.warn("Facet cleanup failed", {
      targetIds: ids.size,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function findOrphanFacets(kv: StateKV): Promise<Facet[]> {
  const facets = await kv.list<Facet>(KV.facets);
  const actionIds = facets.some((f) => f.targetType === "action")
    ? new Set((await kv.list<{ id: string }>(KV.actions)).map((a) => a.id))
    : new Set<string>();
  const live = new Map<string, TargetLiveness | null>();
  let observationIds: Set<string> | null | undefined;
  const orphans: Facet[] = [];
  for (const facet of facets) {
    if (facet.targetType === "action") {
      if (!actionIds.has(facet.targetId)) orphans.push(facet);
      continue;
    }
    const observationTarget = checksObservation(facet.targetId, facet.targetType);
    const cacheKey = `${observationTarget ? "o" : "r"}:${facet.targetId}`;
    if (!live.has(cacheKey)) {
      live.set(cacheKey, await targetLiveness(kv, facet.targetId, observationTarget).catch(() => null));
    }
    const liveness = live.get(cacheKey);
    if (!liveness || facetTargetLive(facet, liveness)) continue;
    if (observationTarget) {
      if (observationIds === undefined) observationIds = await listObservationIds(kv);
      if (!observationIds || observationIds.has(facet.targetId)) continue;
    }
    orphans.push(facet);
  }
  return orphans;
}

const OBSERVATION_SCAN_BATCH = 16;
const UNSESSIONED_OBSERVATION_SCOPE = "migrated";

async function listObservationIds(kv: StateKV): Promise<Set<string> | null> {
  try {
    const sessions = await kv.list<{ id: string }>(KV.sessions);
    const scopes = [...new Set([...sessions.map((session) => session.id), UNSESSIONED_OBSERVATION_SCOPE])];
    const ids = new Set<string>();
    for (let start = 0; start < scopes.length; start += OBSERVATION_SCAN_BATCH) {
      const batch = scopes.slice(start, start + OBSERVATION_SCAN_BATCH);
      const lists = await Promise.all(batch.map((scope) => kv.list<{ id: string }>(KV.observations(scope))));
      for (const list of lists) for (const obs of list) ids.add(obs.id);
    }
    return ids;
  } catch {
    return null;
  }
}

export async function isFacetStillOrphan(kv: StateKV, facet: Facet): Promise<boolean> {
  if (!(await kv.get<Facet>(KV.facets, facet.id))) return false;
  if (facet.targetType === "action") return !(await kv.get(KV.actions, facet.targetId));
  const observationTarget = checksObservation(facet.targetId, facet.targetType);
  const liveness = await targetLiveness(kv, facet.targetId, observationTarget).catch(() => null);
  if (!liveness || facetTargetLive(facet, liveness)) return false;
  if (observationTarget) {
    const present = await kv.get(KV.observations(UNSESSIONED_OBSERVATION_SCOPE), facet.targetId).then(
      (value) => value != null,
      () => true,
    );
    if (present) return false;
  }
  return true;
}

function facetPairKey(dimension: string, value: string): string {
  return JSON.stringify([dimension, value]);
}

export async function attachMemoryFacets(
  kv: StateKV,
  targetId: string,
  facets: readonly ParsedFacet[],
  options?: { migrateFromId?: string; now?: string },
): Promise<string[]> {
  const migrateFromId = options?.migrateFromId;
  if (facets.length === 0 && !migrateFromId) return [];

  const existingAll = await kv.list<Facet>(KV.facets);
  const supersededFacets = migrateFromId
    ? existingAll.filter((f) => f.targetId === migrateFromId && f.targetType === "memory")
    : [];
  if (facets.length === 0 && supersededFacets.length === 0) return [];

  const now = options?.now ?? new Date().toISOString();
  const existingKeys = new Set(
    existingAll
      .filter((f) => f.targetId === targetId && f.targetType === "memory")
      .map((f) => facetPairKey(f.dimension, f.value)),
  );
  const desired: Array<{ dimension: string; value: string; pairKey: string; display: string }> = [];
  const seen = new Set<string>();
  const addDesired = (dimension: string, value: string) => {
    const pairKey = facetPairKey(dimension, value);
    if (seen.has(pairKey)) return;
    seen.add(pairKey);
    desired.push({ dimension, value, pairKey, display: `${dimension}:${value}` });
  };

  for (const prev of supersededFacets) {
    addDesired(prev.dimension, prev.value);
  }
  for (const next of facets) {
    addDesired(next.dimension, next.value);
  }

  // Write the successor's facets before deleting the superseded ones so a
  // storage error mid-write can roll back without leaving the old version
  // untagged. Record each id before awaiting set() so an ack-loss error after
  // persistence still gets cleaned up.
  const createdIds: string[] = [];
  try {
    for (const entry of desired) {
      if (existingKeys.has(entry.pairKey)) continue;
      const facet: Facet = {
        id: generateId("fct"),
        targetId,
        targetType: "memory",
        dimension: entry.dimension,
        value: entry.value,
        createdAt: now,
      };
      createdIds.push(facet.id);
      await kv.set(KV.facets, facet.id, facet);
    }
  } catch (error) {
    await Promise.all(createdIds.map((id) => kv.delete(KV.facets, id).catch(() => {})));
    throw error;
  }

  if (supersededFacets.length > 0) {
    await Promise.all(
      supersededFacets.map((f) =>
        kv.delete(KV.facets, f.id).catch((err) => {
          logger.warn("Failed to remove superseded facet after migration", {
            facetId: f.id,
            supersededId: migrateFromId,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      ),
    );
  }

  return desired.map((entry) => entry.display);
}

export function registerFacetsFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::facet-tag", 
    async (data: {
      targetId: string;
      targetType: string;
      dimension: string;
      value: string;
    }) => {
      if (!data.targetId || typeof data.targetId !== "string") {
        return { success: false, error: "targetId is required" };
      }

      const validTypes = ["action", "memory", "observation"];
      if (!validTypes.includes(data.targetType)) {
        return {
          success: false,
          error: `targetType must be one of: ${validTypes.join(", ")}`,
        };
      }

      if (
        !data.dimension ||
        typeof data.dimension !== "string" ||
        data.dimension.trim() === ""
      ) {
        return { success: false, error: "dimension is required" };
      }

      if (
        !data.value ||
        typeof data.value !== "string" ||
        data.value.trim() === ""
      ) {
        return { success: false, error: "value is required" };
      }

      const dimension = data.dimension.trim();
      const value = data.value.trim();

      const existing = await kv.list<Facet>(KV.facets);
      const duplicate = existing.find(
        (f) =>
          f.targetId === data.targetId &&
          f.dimension === dimension &&
          f.value === value,
      );
      if (duplicate) {
        return { success: true, facet: duplicate, skipped: true };
      }

      const facet: Facet = {
        id: generateId("fct"),
        targetId: data.targetId,
        targetType: data.targetType as Facet["targetType"],
        dimension,
        value,
        createdAt: new Date().toISOString(),
      };

      await kv.set(KV.facets, facet.id, facet);
      return { success: true, facet };
    },
  );

  sdk.registerFunction("mem::facet-untag", 
    async (data: {
      targetId: string;
      dimension: string;
      value?: string;
    }) => {
      if (!data.targetId) {
        return { success: false, error: "targetId is required" };
      }
      if (!data.dimension) {
        return { success: false, error: "dimension is required" };
      }

      const all = await kv.list<Facet>(KV.facets);
      const matches = all.filter((f) => {
        if (f.targetId !== data.targetId || f.dimension !== data.dimension) {
          return false;
        }
        if (data.value !== undefined) {
          return f.value === data.value;
        }
        return true;
      });

      for (const f of matches) {
        await kv.delete(KV.facets, f.id);
      }

      return { success: true, removed: matches.length };
    },
  );

  sdk.registerFunction("mem::facet-query", 
    async (data: {
      matchAll?: string[];
      matchAny?: string[];
      targetType?: string;
      limit?: number;
    }) => {
      if (
        (!data.matchAll || data.matchAll.length === 0) &&
        (!data.matchAny || data.matchAny.length === 0)
      ) {
        return {
          success: false,
          error: "at least one of matchAll or matchAny is required",
        };
      }
      const { limit = 50 } = data;
      if (!Number.isInteger(limit) || limit < 1) {
        return { success: false, error: "limit must be a positive integer" };
      }

      const all = await kv.list<Facet>(KV.facets);
      const filtered = data.targetType
        ? all.filter((f) => f.targetType === data.targetType)
        : all;

      const targetFacetMap = new Map<string, { targetType: string; facetKeys: Set<string> }>();
      for (const f of filtered) {
        const key = `${f.dimension}:${f.value}`;
        let entry = targetFacetMap.get(f.targetId);
        if (!entry) {
          entry = { targetType: f.targetType, facetKeys: new Set() };
          targetFacetMap.set(f.targetId, entry);
        }
        entry.facetKeys.add(key);
      }

      const results: Array<{ targetId: string; targetType: string; matchedFacets: string[] }> = [];

      for (const [targetId, entry] of targetFacetMap) {
        const matched: string[] = [];

        if (data.matchAll && data.matchAll.length > 0) {
          const allPresent = data.matchAll.every((k) => entry.facetKeys.has(k));
          if (!allPresent) continue;
          for (const k of data.matchAll) {
            if (!matched.includes(k)) matched.push(k);
          }
        }

        if (data.matchAny && data.matchAny.length > 0) {
          const anyPresent = data.matchAny.filter((k) => entry.facetKeys.has(k));
          if (anyPresent.length === 0) continue;
          for (const k of anyPresent) {
            if (!matched.includes(k)) matched.push(k);
          }
        }

        results.push({
          targetId,
          targetType: entry.targetType,
          matchedFacets: matched,
        });
      }

      return { success: true, results: results.slice(0, limit) };
    },
  );

  sdk.registerFunction("mem::facet-get", 
    async (data: { targetId: string }) => {
      if (!data.targetId) {
        return { success: false, error: "targetId is required" };
      }

      const all = await kv.list<Facet>(KV.facets);
      const targetFacets = all.filter((f) => f.targetId === data.targetId);

      const dimMap = new Map<string, string[]>();
      for (const f of targetFacets) {
        let values = dimMap.get(f.dimension);
        if (!values) {
          values = [];
          dimMap.set(f.dimension, values);
        }
        values.push(f.value);
      }

      const dimensions = Array.from(dimMap.entries()).map(([dimension, values]) => ({
        dimension,
        values,
      }));

      return { success: true, dimensions };
    },
  );

  sdk.registerFunction("mem::facet-stats", 
    async (data: { targetType?: string }) => {
      const all = await kv.list<Facet>(KV.facets);
      const filtered = data.targetType
        ? all.filter((f) => f.targetType === data.targetType)
        : all;

      const dimMap = new Map<string, Map<string, number>>();
      for (const f of filtered) {
        let valueMap = dimMap.get(f.dimension);
        if (!valueMap) {
          valueMap = new Map();
          dimMap.set(f.dimension, valueMap);
        }
        valueMap.set(f.value, (valueMap.get(f.value) || 0) + 1);
      }

      const dimensions = Array.from(dimMap.entries()).map(([dimension, valueMap]) => ({
        dimension,
        values: Array.from(valueMap.entries()).map(([value, count]) => ({
          value,
          count,
        })),
      }));

      return { success: true, dimensions, totalFacets: filtered.length };
    },
  );

  sdk.registerFunction("mem::facet-dimensions", 
    async () => {
      const all = await kv.list<Facet>(KV.facets);

      const counts = new Map<string, number>();
      for (const f of all) {
        counts.set(f.dimension, (counts.get(f.dimension) || 0) + 1);
      }

      const dimensions = Array.from(counts.entries()).map(([dimension, count]) => ({
        dimension,
        count,
      }));

      return { success: true, dimensions };
    },
  );
}
