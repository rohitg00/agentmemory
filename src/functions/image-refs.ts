import { existsSync } from "node:fs";
import { TriggerAction, type IIIClient } from "iii-sdk";
import { KV } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { deleteImage, isManagedImagePath, touchImage } from "../utils/image-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { logger } from "../logger.js";

/** The images that a record counts for, and that deleting it releases. */
export function imageRefsOf(record: { imageData?: string; imageRef?: string } | null | undefined): Set<string> {
  return new Set([record?.imageData, record?.imageRef].filter((ref): ref is string => typeof ref === "string" && ref.length > 0));
}

export async function getImageRefCount(kv: StateKV, filePath: string): Promise<number> {
  const count = await kv.get<number>(KV.imageRefs, filePath);
  return count ? Number(count) : 0;
}

async function addImageRef(kv: StateKV, filePath: string): Promise<void> {
  const current = await getImageRefCount(kv, filePath);
  await kv.set(KV.imageRefs, filePath, current + 1);
  await touchImage(filePath);
}

export async function incrementImageRef(kv: StateKV, filePath: string): Promise<void> {
  return withKeyedLock(`imgRef:${filePath}`, () => addImageRef(kv, filePath));
}

/**
 * Makes the image of a restored record usable again. Counts the record if `count`
 * is set, even without the file, because a later capture can write the same file
 * again. Puts a saved vector back if the image has a file and no vector. The quota
 * cleanup deletes files under the same lock, so a file seen here stays.
 */
export async function restoreImageRef(
  kv: StateKV,
  filePath: string,
  { count, vector }: { count: boolean; vector?: unknown },
): Promise<void> {
  if (!isManagedImagePath(filePath)) return;
  return withKeyedLock(`imgRef:${filePath}`, async () => {
    if (count) await addImageRef(kv, filePath);
    if (vector && existsSync(filePath) && !await kv.get(KV.imageEmbeddings, filePath)) await kv.set(KV.imageEmbeddings, filePath, vector);
  });
}

export async function decrementImageRef(kv: StateKV, sdk: IIIClient, filePath: string): Promise<void> {
  return withKeyedLock(`imgRef:${filePath}`, async () => {
    const current = await getImageRefCount(kv, filePath);
    if (current <= 1) {
      await kv.delete(KV.imageEmbeddings, filePath);
      await kv.delete(KV.imageRefs, filePath);
      const { deletedBytes } = await deleteImage(filePath);
      if (deletedBytes > 0) {
        sdk.trigger({
          function_id: "mem::disk-size-delta",
          payload: { deltaBytes: -deletedBytes },
          action: TriggerAction.Void(),
        });
      }
    } else {
      await kv.set(KV.imageRefs, filePath, current - 1);
    }
  });
}

export async function releaseImageRef(kv: StateKV, sdk: IIIClient, ownerId: string, filePath: string): Promise<void> {
  try {
    await decrementImageRef(kv, sdk, filePath);
  } catch (err) {
    logger.warn("Image reference release failed after delete", {
      ownerId,
      imageRef: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
