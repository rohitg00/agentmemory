import { TriggerAction, type IIIClient } from "iii-sdk";
import { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { IMAGES_DIR, getMaxBytes, deleteImage } from "../utils/image-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import {
  createImageReferenceScan,
  getImageRefCount,
  imageRefKey,
  inspectImageReference,
  retryImageRefReleases,
} from "./image-refs.js";
import { logger } from "../logger.js";

const GRACE_PERIOD_MS = 30_000;

export function registerImageQuotaCleanup(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction(
    "mem::image-quota-cleanup",
    async () => {
      const now = Date.now();

      return withKeyedLock("system:cleanupLock", async () => {
        try {
          await retryImageRefReleases(kv, sdk, now);
        } catch (err) {
          logger.warn("Image reference release retries failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        const scan = createImageReferenceScan(kv);
        let totalSize = 0;
        const fileStats: Array<{ filePath: string; size: number; mtimeMs: number }> = [];

        try {
          const files = await readdir(IMAGES_DIR);
          for (const file of files) {
            if (file.startsWith(".")) continue;
            const filePath = join(IMAGES_DIR, file);
            const s = await stat(filePath);
            if (s.isFile()) {
              fileStats.push({ filePath, size: s.size, mtimeMs: s.mtimeMs });
              totalSize += s.size;
            }
          }
        } catch {
          return { success: true, evicted: 0, freedBytes: 0 };
        }

        const limit = getMaxBytes();
        if (totalSize <= limit) {
          return { success: true, evicted: 0, freedBytes: 0, underQuota: true };
        }

        fileStats.sort((a, b) => a.mtimeMs - b.mtimeMs);

        let totalToFree = totalSize - limit;
        let evicted = 0;
        let freedBytes = 0;

        for (const f of fileStats) {
          if (totalToFree <= 0) break;

          if (now - f.mtimeMs < GRACE_PERIOD_MS) {
            continue;
          }

          const fileRef = imageRefKey(f.filePath);
          await withKeyedLock(`imgRef:${fileRef}`, async () => {
            let refCount: number;
            try {
              refCount = await getImageRefCount(kv, fileRef);
            } catch (err) {
              // Fail-closed: if we cannot determine refCount we must NOT
              // delete the image. Previously we let refCount fall through
              // to the default 0 and evicted, which risks deleting
              // still-referenced images on transient KV errors.
              logger.error("Failed to read refCount; skipping eviction", {
                filePath: fileRef,
                error: err instanceof Error ? err.message : String(err),
              });
              return;
            }

            if (refCount > 0) {
              return;
            }

            let referenceState: "referenced" | "pinned" | "none" = "none";
            try {
              referenceState = await inspectImageReference(kv, fileRef, scan);
            } catch (err) {
              logger.error("Failed to reconcile image references; skipping eviction", {
                filePath: fileRef,
                error: err instanceof Error ? err.message : String(err),
              });
              return;
            }
            if (referenceState === "pinned") {
              return;
            }
            if (referenceState === "referenced") {
              try {
                await kv.set(KV.imageRefs, fileRef, 1);
              } catch (err) {
                logger.warn("Failed to repair image refCount; skipping eviction", {
                  filePath: fileRef,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              return;
            }

            let deletedBytes = 0;
            try {
              ({ deletedBytes } = await deleteImage(fileRef));
            } catch (err) {
              logger.warn("Failed to delete unreferenced image during quota cleanup", {
                filePath: fileRef,
                error: err instanceof Error ? err.message : String(err),
              });
              return;
            }
            if (deletedBytes > 0) {
              sdk.trigger({
                function_id: "mem::disk-size-delta",
                payload: { deltaBytes: -deletedBytes },
                action: TriggerAction.Void(),
              });
              totalToFree -= deletedBytes;
              freedBytes += deletedBytes;
              evicted++;
            }
          });
        }

        if (evicted > 0) {
          const freedMb = (freedBytes / (1024 * 1024)).toFixed(1);
          logger.info("Image quota cleanup complete", { evicted, freedMb });
        }

        return { success: true, evicted, freedBytes };
      });
    },
  );
}
