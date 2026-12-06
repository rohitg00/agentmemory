import { createHash } from "node:crypto";
import { TriggerAction, type IIIClient } from "iii-sdk";
import { KV } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { deleteImage, touchImage } from "../utils/image-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { logger } from "../logger.js";
import type { CompressedObservation, ImageRefOwner, Memory, Session } from "../types.js";

export function imageReferencePaths(row: { imageData?: string; imageRef?: string } | null | undefined): string[] {
  return [...new Set([row?.imageData, row?.imageRef].filter((path): path is string => typeof path === "string" && path.length > 0))];
}

function imageRefOwnerKey(ownerId: string): string {
  return createHash("sha256").update(ownerId).digest("hex");
}

export async function getImageRefCount(kv: StateKV, filePath: string): Promise<number> {
  const count = await kv.get<number>(KV.imageRefs, filePath);
  return count ? Number(count) : 0;
}

export async function incrementImageRef(kv: StateKV, filePath: string): Promise<void> {
  return withKeyedLock(`imgRef:${filePath}`, async () => {
    const current = await getImageRefCount(kv, filePath);
    await kv.set(KV.imageRefs, filePath, current + 1);
    await touchImage(filePath);
  });
}

export type ImageRefAcquisition = "existing" | "incremented" | "adopted";

export async function acquireImageRef(kv: StateKV, ownerId: string, filePath: string, options?: { adoptLegacy?: boolean }): Promise<ImageRefAcquisition> {
  return withKeyedLock(`imgRef:${filePath}`, async () => {
    const ownerKey = imageRefOwnerKey(ownerId);
    if (await kv.get(KV.imageRefOwners(filePath), ownerKey)) {
      if ((await getImageRefCount(kv, filePath)) === 0) {
        await kv.set(KV.imageRefs, filePath, 1);
        await touchImage(filePath);
      }
      return "existing";
    }
    let adopted = false;
    try {
      const current = await getImageRefCount(kv, filePath);
      if (options?.adoptLegacy === true) {
        const recordedOwners = (await collectAll<ImageRefOwner>(kv, KV.imageRefOwners(filePath))).length;
        adopted = current - recordedOwners > 0;
      }
      await kv.set(KV.imageRefOwners(filePath), ownerKey, {
        ownerId,
        imageRef: filePath,
        createdAt: new Date().toISOString(),
      });
      if (!adopted) await kv.set(KV.imageRefs, filePath, current + 1);
    } catch (error) {
      await kv.delete(KV.imageRefOwners(filePath), ownerKey).catch(() => {});
      throw error;
    }
    await touchImage(filePath);
    return adopted ? "adopted" : "incremented";
  });
}

export async function unpinImageRef(kv: StateKV, filePath: string): Promise<void> {
  return withKeyedLock(`imgRef:${filePath}`, async () => {
    const current = await getImageRefCount(kv, filePath);
    if (current <= 1) await kv.delete(KV.imageRefs, filePath);
    else await kv.set(KV.imageRefs, filePath, current - 1);
  });
}


export async function hasRemainingImageReference(kv: StateKV, filePath: string): Promise<boolean> {
  const owners = await collectAll<ImageRefOwner>(kv, KV.imageRefOwners(filePath));
  if (owners.length > 0) return true;
  const [sessions, memories] = await Promise.all([
    collectAll<Session>(kv, KV.sessions),
    collectAll<Memory>(kv, KV.memories),
  ]);
  if (memories.some((memory) => imageReferencePaths(memory).includes(filePath))) return true;
  for (const session of sessions) {
    const observations = await collectAll<CompressedObservation>(kv, KV.observations(session.id));
    if (observations.some((observation) => imageReferencePaths(observation).includes(filePath))) return true;
  }
  return false;
}

async function decrementImageRefLocked(kv: StateKV, sdk: IIIClient, filePath: string, unlinkUnused = true): Promise<void> {
  const current = await getImageRefCount(kv, filePath);
  if (current <= 1) {
    let stillReferenced = true;
    try {
      stillReferenced = await hasRemainingImageReference(kv, filePath);
    } catch (error) {
      logger.warn("Image reference reconciliation failed; preserving image", {
        imageRef: filePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (stillReferenced) {
      await kv.set(KV.imageRefs, filePath, 1);
      return;
    }
    await kv.delete(KV.imageEmbeddings, filePath);
    await kv.delete(KV.imageRefs, filePath);
    if (unlinkUnused) {
      const { deletedBytes } = await deleteImage(filePath);
      if (deletedBytes > 0) {
        sdk.trigger({
          function_id: "mem::disk-size-delta",
          payload: { deltaBytes: -deletedBytes },
          action: TriggerAction.Void(),
        });
      }
    }
  } else {
    await kv.set(KV.imageRefs, filePath, current - 1);
  }
}

export async function decrementImageRef(kv: StateKV, sdk: IIIClient, filePath: string): Promise<void> {
  return withKeyedLock(`imgRef:${filePath}`, () => decrementImageRefLocked(kv, sdk, filePath));
}


async function countUnrecordedImageReferences(kv: StateKV, filePath: string): Promise<{ owners: number; unrecordedRows: number }> {
  const ownersForPath = await collectAll<ImageRefOwner>(kv, KV.imageRefOwners(filePath));
  const ownerIds = new Set(ownersForPath.map((owner) => owner.ownerId));
  let unrecordedRows = 0;
  const memories = await collectAll<Memory>(kv, KV.memories);
  for (const memory of memories) {
    if (!ownerIds.has(memory.id) && imageReferencePaths(memory).includes(filePath)) unrecordedRows++;
  }
  const sessions = await collectAll<Session>(kv, KV.sessions);
  for (const session of sessions) {
    const observations = await collectAll<CompressedObservation>(kv, KV.observations(session.id));
    for (const observation of observations) {
      if (!ownerIds.has(observation.id) && imageReferencePaths(observation).includes(filePath)) unrecordedRows++;
    }
  }
  return { owners: ownersForPath.length, unrecordedRows };
}

async function legacyReleaseContributed(kv: StateKV, filePath: string): Promise<boolean> {
  const current = await getImageRefCount(kv, filePath);
  if (current === 0) return false;
  try {
    const { owners, unrecordedRows } = await countUnrecordedImageReferences(kv, filePath);
    return Math.max(0, current - owners) > unrecordedRows;
  } catch (error) {
    logger.warn("Image legacy ownership reconciliation failed; preserving count", {
      imageRef: filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}


export async function removeImageRefOwner(kv: StateKV, ownerId: string, filePath: string): Promise<void> {
  return withKeyedLock(`imgRef:${filePath}`, async () => {
    await kv.delete(KV.imageRefOwners(filePath), imageRefOwnerKey(ownerId));
  });
}

export async function releaseOwnedImageRef(kv: StateKV, sdk: IIIClient, ownerId: string, filePath: string, options?: { unlinkUnused?: boolean }): Promise<void> {
  return withKeyedLock(`imgRef:${filePath}`, async () => {
    const ownerKey = imageRefOwnerKey(ownerId);
    const owned = Boolean(await kv.get(KV.imageRefOwners(filePath), ownerKey));
    if (owned) await kv.delete(KV.imageRefOwners(filePath), ownerKey);
    if (!owned && !(await legacyReleaseContributed(kv, filePath))) return;
    await decrementImageRefLocked(kv, sdk, filePath, options?.unlinkUnused ?? true);
  });
}


export async function releaseOwnedImageRefs(kv: StateKV, sdk: IIIClient, ownerId: string, filePaths: string[]): Promise<void> {
  const errors: unknown[] = [];
  for (const filePath of filePaths) {
    try {
      await releaseOwnedImageRef(kv, sdk, ownerId, filePath);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Image reference cleanup failed");
}

export async function releaseImageRef(kv: StateKV, sdk: IIIClient, ownerId: string, filePath: string): Promise<void> {
  try {
    await releaseOwnedImageRef(kv, sdk, ownerId, filePath);
  } catch (err) {
    logger.warn("Image reference release failed after delete", {
      ownerId,
      imageRef: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
