import type { IIIClient } from "iii-sdk";
import type { Memory, GovernanceFilter, AuditEntry } from "../types.js";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { deleteMemoryUnderLock } from "../state/memory-utils.js";
import { recordAudit, safeAudit, queryAudit } from "./audit.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { getSearchIndex, vectorIndexRemove, flushIndexSave } from "./search.js";
import { locateObservations } from "../state/obs-index.js";
import { logger } from "../logger.js";
const BULK_FILTER_KEYS = ["type", "dateFrom", "dateTo", "project", "qualityBelow"];
const BULK_CONTROL_KEYS = ["dryRun", "reason"];

type DeleteFailure = { id: string; error: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function deleteMemoryRecord(
  kv: StateKV,
  id: string,
): Promise<"deleted" | "missing"> {
  if (!(await deleteMemoryUnderLock(kv, KV.memories, id))) return "missing";
  await deleteAccessLog(kv, id);
  getSearchIndex().remove(id);
  vectorIndexRemove(id);
  return "deleted";
}

type ForgetResult = {
  notFound?: string[];
  failures?: DeleteFailure[];
  cleanupFailures?: DeleteFailure[];
};

// Search returns observations beside memories, so an ID given for deletion can
// belong to either. Observations go through mem::forget, which also clears what
// was derived from them.
async function forgetObservations(
  sdk: IIIClient,
  kv: StateKV,
  ids: string[],
): Promise<{ deleted: string[]; notFound: string[]; failures: DeleteFailure[]; cleanupFailures: DeleteFailure[] }> {
  const bySession = new Map<string, string[]>();
  const deleted: string[] = [];
  const notFound: string[] = [];
  const failures: DeleteFailure[] = [];
  const cleanupFailures: DeleteFailure[] = [];
  const { found, unread } = await locateObservations(kv, ids);
  if (unread.size > 0) logger.warn("Observation lookup failed", { observations: unread.size });
  for (const id of ids) {
    const sessionId = found.get(id);
    if (sessionId) bySession.set(sessionId, [...(bySession.get(sessionId) ?? []), id]);
    else if (unread.has(id)) failures.push({ id, error: "lookup_failed" });
    else notFound.push(id);
  }
  for (const [sessionId, observationIds] of bySession) {
    try {
      const result = await sdk.trigger<unknown, ForgetResult>({
        function_id: "mem::forget",
        payload: { sessionId, observationIds },
      });
      cleanupFailures.push(...(result?.cleanupFailures ?? []));
      const missing = new Set(result?.notFound ?? []);
      const failed = new Set((result?.failures ?? []).map((failure) => failure.id));
      for (const id of observationIds) {
        if (failed.has(id)) failures.push({ id, error: "delete_failed" });
        else if (missing.has(id)) notFound.push(id);
        else deleted.push(id);
      }
    } catch (err) {
      logger.warn("Observation delete failed", { sessionId, error: errorMessage(err) });
      for (const id of observationIds) failures.push({ id, error: "delete_failed" });
    }
  }
  return { deleted, notFound, failures, cleanupFailures };
}

export function registerGovernanceFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::governance-delete",
    async (data: { memoryIds: string[]; reason?: string }) => {
      if (
        !data.memoryIds ||
        !Array.isArray(data.memoryIds) ||
        data.memoryIds.length === 0
      ) {
        return { success: false, error: "memoryIds array is required" };
      }

      const deletedIds: string[] = [];
      const unresolved: string[] = [];
      const failures: DeleteFailure[] = [];
      for (const id of [...new Set(data.memoryIds)]) {
        try {
          if ((await deleteMemoryRecord(kv, id)) === "deleted") {
            deletedIds.push(id);
          } else {
            unresolved.push(id);
          }
        } catch (err) {
          logger.warn("Governance delete failed", {
            memoryId: id,
            error: errorMessage(err),
          });
          failures.push({ id, error: "delete_failed" });
        }
      }

      const observations = await forgetObservations(sdk, kv, unresolved);
      const { notFound, cleanupFailures } = observations;
      failures.push(...observations.failures);

      // Sweeping notFound ids too lets a retried delete clean up after a
      // partial failure or an older version; the helper itself skips ids that
      // still resolve in either memory scope.
      await deleteFacetsForTargets(kv, [...deletedIds, ...notFound]);

      const deleted = deletedIds.length + observations.deleted.length;
      if (deletedIds.length > 0) await flushIndexSave();

      if (deleted > 0 || failures.length > 0) {
        try {
          await recordAudit(
            kv,
            "delete",
            "mem::governance-delete",
            [...deletedIds, ...observations.deleted],
            {
              reason: data.reason || "manual deletion",
              deleted,
              observationsDeleted: observations.deleted.length,
              requested: data.memoryIds.length,
              notFound: notFound.length,
              failed: failures.length,
              failures: failures.length > 0 ? failures : undefined,
            },
          );
        } catch (err) {
          // The records are gone by now, so this must not hide what was deleted.
          logger.warn("Governance delete audit failed", { error: errorMessage(err) });
          cleanupFailures.push({ id: "mem::governance-delete", error: "audit_failed" });
        }
      }

      logger.info("Governance delete", {
        requested: data.memoryIds.length,
        deleted,
        notFound: notFound.length,
        failed: failures.length,
      });
      return {
        success: failures.length === 0,
        deleted,
        total: data.memoryIds.length,
        observationsDeleted: observations.deleted.length,
        notFound,
        failed: failures.length,
        failures: failures.length > 0 ? failures : undefined,
        cleanupFailed: cleanupFailures.length,
        cleanupFailures: cleanupFailures.length > 0 ? cleanupFailures : undefined,
      };
    },
  );

  sdk.registerFunction("mem::governance-bulk",
    async (input: GovernanceFilter & { dryRun?: boolean; reason?: string }) => {
      const data = input ?? {};
      const unsupported = Object.keys(data).filter(
        (key) => !BULK_FILTER_KEYS.includes(key) && !BULK_CONTROL_KEYS.includes(key),
      );
      if (unsupported.length > 0) {
        return {
          success: false,
          error: `Unsupported bulk delete filter: ${unsupported.join(", ")}. Supported filters: ${BULK_FILTER_KEYS.join(", ")}`,
        };
      }
      if (
        data.project !== undefined &&
        (typeof data.project !== "string" || data.project.trim().length === 0)
      ) {
        return { success: false, error: "project must be a non-empty string" };
      }

      const hasFilter =
        (data.type && data.type.length > 0) ||
        data.dateFrom ||
        data.dateTo ||
        (typeof data.project === "string" && data.project.length > 0) ||
        data.qualityBelow !== undefined;
      if (!hasFilter) {
        return {
          success: false,
          error: `At least one filter is required for bulk delete (${BULK_FILTER_KEYS.join(", ")})`,
        };
      }

      const memories = await collectAll<Memory>(kv, KV.memories);
      let candidates = memories;

      if (data.type && data.type.length > 0) {
        candidates = candidates.filter((m) => data.type!.includes(m.type));
      }
      if (data.dateFrom) {
        const from = new Date(data.dateFrom).getTime();
        if (Number.isNaN(from)) {
          return { success: false, error: "Invalid dateFrom format" };
        }
        candidates = candidates.filter(
          (m) => new Date(m.createdAt).getTime() >= from,
        );
      }
      if (data.dateTo) {
        const to = new Date(data.dateTo).getTime();
        if (Number.isNaN(to)) {
          return { success: false, error: "Invalid dateTo format" };
        }
        candidates = candidates.filter(
          (m) => new Date(m.createdAt).getTime() <= to,
        );
      }
      if (typeof data.project === "string" && data.project.length > 0) {
        candidates = candidates.filter((m) => m.project === data.project);
      }
      if (data.qualityBelow !== undefined) {
        candidates = candidates.filter((m) => m.strength < data.qualityBelow!);
      }

      if (data.dryRun) {
        return {
          success: true,
          dryRun: true,
          wouldDelete: candidates.length,
          ids: candidates.map((m) => m.id),
        };
      }

      const BATCH_SIZE = 50;
      const successfulIds: string[] = [];
      const notFound: string[] = [];
      const failures: DeleteFailure[] = [];
      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const results = await Promise.allSettled(
          batch.map((mem) => deleteMemoryRecord(kv, mem.id)),
        );
        results.forEach((result, j) => {
          const mem = batch[j];
          if (result.status === "rejected") {
            logger.warn("Governance bulk delete failed", {
              memoryId: mem.id,
              error: errorMessage(result.reason),
            });
            failures.push({ id: mem.id, error: "delete_failed" });
          } else if (result.value === "deleted") {
            successfulIds.push(mem.id);
          } else {
            notFound.push(mem.id);
          }
        });
      }

      await deleteFacetsForTargets(kv, [...successfulIds, ...notFound]);

      if (successfulIds.length > 0) await flushIndexSave();

      if (successfulIds.length > 0 || failures.length > 0) {
        await safeAudit(
          kv,
          "delete",
          "mem::governance-bulk",
          successfulIds,
          {
            filter: data,
            deleted: successfulIds.length,
            notFound: notFound.length,
            failed: failures.length,
            failures: failures.length > 0 ? failures : undefined,
          },
        );
      }

      logger.info("Governance bulk delete", {
        deleted: successfulIds.length,
        notFound: notFound.length,
        failed: failures.length,
      });
      return {
        success: failures.length === 0,
        deleted: successfulIds.length,
        notFound,
        failed: failures.length,
        failures: failures.length > 0 ? failures : undefined,
      };
    },
  );

  sdk.registerFunction("mem::audit-query",
    async (data?: {
      operation?: AuditEntry["operation"];
      dateFrom?: string;
      dateTo?: string;
      query?: string;
      limit?: number;
    }) => {
      return queryAudit(kv, data);
    },
  );
}
