import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { TriggerAction, type IIIClient } from "iii-sdk";
import { KV } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { deleteImage, isManagedImagePath, touchImage } from "../utils/image-store.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { logger } from "../logger.js";
import type { CompressedObservation, ImageRefOwner, ImageRefRelease, Memory, Session } from "../types.js";

// Abandoned import pins are reclaimed only after this long, well past the import function timeout.
const PIN_RECLAIM_AFTER_MS = 15 * 60 * 1000;
const activePinOwners = new Set<string>();
// When each owner last released each image, oldest first, so a scan read
// earlier stops counting that row for that image. Kept well past any one
// cleanup run.
const RELEASE_MEMORY_MS = 15 * 60 * 1000;
const releasedAt = new Map<string, number>();

function ownerPathKey(ownerId: string, path: string): string {
  return JSON.stringify([ownerId, path]);
}

function noteReleased(key: string): void {
  const now = Date.now();
  releasedAt.delete(key);
  releasedAt.set(key, now);
  for (const [id, at] of releasedAt) {
    if (now - at < RELEASE_MEMORY_MS) break;
    releasedAt.delete(id);
  }
}

export function imageRefKey(filePath: string): string {
  return isManagedImagePath(filePath) ? resolve(filePath) : filePath;
}

export function imageReferencePaths(row: { imageData?: string; imageRef?: string } | null | undefined): string[] {
  const paths = [row?.imageData, row?.imageRef].filter((path): path is string => typeof path === "string" && path.length > 0);
  return [...new Set(paths.map(imageRefKey))];
}

export function observationImageOwner(sessionId: string, id: string): string {
  return JSON.stringify(["observation", sessionId, id]);
}

export function memoryImageOwner(id: string): string {
  return JSON.stringify(["memory", id]);
}

/** True when the owner's row is stored and references `path`, as after an import restores it. */
async function ownerRowReferences(kv: StateKV, ownerId: string, path: string): Promise<boolean> {
  let owner: unknown;
  try {
    owner = JSON.parse(ownerId);
  } catch {
    return false;
  }
  if (!Array.isArray(owner) || !owner.every((part) => typeof part === "string")) return false;
  let row: { imageData?: string; imageRef?: string } | null = null;
  if (owner[0] === "memory" && owner.length === 2) row = await kv.get<Memory>(KV.memories, owner[1]);
  else if (owner[0] === "observation" && owner.length === 3) row = await kv.get<CompressedObservation>(KV.observations(owner[1]), owner[2]);
  return imageReferencePaths(row).includes(path);
}

function imageRefOwnerKey(ownerId: string): string {
  return createHash("sha256").update(ownerId).digest("hex");
}

function imageRefReleaseKey(ownerId: string, filePath: string): string {
  return createHash("sha256").update(`${ownerId}\0${filePath}`).digest("hex");
}

/**
 * Which stored rows reference each image, read once and shared by every release
 * in one cleanup. A row whose owner is released after the read no longer
 * counts, whichever cleanup released it, so deleted rows do not keep their
 * images alive; rows added later carry owner records.
 */
export type ImageReferenceScan = {
  rowOwners(filePath: string): Promise<string[]>;
  drop(ownerId: string, filePath: string): void;
};

export function createImageReferenceScan(kv: StateKV): ImageReferenceScan {
  let rows: Promise<Map<string, Set<string>>> | undefined;
  const dropped = new Set<string>();
  let loadedAt = 0;
  const load = async () => {
    loadedAt = Date.now();
    const byPath = new Map<string, Set<string>>();
    const add = (ownerId: string, row: { imageData?: string; imageRef?: string }) => {
      for (const path of imageReferencePaths(row)) {
        if (!byPath.has(path)) byPath.set(path, new Set());
        byPath.get(path)!.add(ownerId);
      }
    };
    const [sessions, memories] = await Promise.all([
      collectAll<Session>(kv, KV.sessions),
      collectAll<Memory>(kv, KV.memories),
    ]);
    for (const memory of memories) add(memoryImageOwner(memory.id), memory);
    for (const session of sessions) {
      for (const observation of await collectAll<CompressedObservation>(kv, KV.observations(session.id))) {
        add(observationImageOwner(session.id, observation.id), observation);
      }
    }
    return byPath;
  };
  return {
    async rowOwners(filePath) {
      rows ??= load().catch((error) => {
        rows = undefined;
        throw error;
      });
      const path = imageRefKey(filePath);
      return [...((await rows).get(path) ?? [])].filter((ownerId) => {
        const key = ownerPathKey(ownerId, path);
        return !dropped.has(key) && (releasedAt.get(key) ?? -Infinity) < loadedAt;
      });
    },
    drop(ownerId, filePath) {
      dropped.add(ownerPathKey(ownerId, imageRefKey(filePath)));
    },
  };
}

export async function getImageRefCount(kv: StateKV, filePath: string): Promise<number> {
  const count = await kv.get<number>(KV.imageRefs, imageRefKey(filePath));
  return count ? Number(count) : 0;
}

export async function incrementImageRef(kv: StateKV, filePath: string): Promise<void> {
  const path = imageRefKey(filePath);
  return withKeyedLock(`imgRef:${path}`, async () => {
    const current = await getImageRefCount(kv, path);
    await kv.set(KV.imageRefs, path, current + 1);
    await touchImage(path);
  });
}

export type ImageRefAcquisition = "existing" | "incremented" | "adopted";

export async function acquireImageRef(kv: StateKV, ownerId: string, filePath: string, options?: { adoptLegacy?: boolean }): Promise<ImageRefAcquisition> {
  const path = imageRefKey(filePath);
  return withKeyedLock(`imgRef:${path}`, async () => {
    const ownerKey = imageRefOwnerKey(ownerId);
    if (await kv.get(KV.imageRefOwners(path), ownerKey)) {
      if ((await getImageRefCount(kv, path)) === 0) {
        await kv.set(KV.imageRefs, path, 1);
        await touchImage(path);
      }
      return "existing";
    }
    let adopted = false;
    try {
      const current = await getImageRefCount(kv, path);
      if (options?.adoptLegacy === true) {
        const recordedOwners = (await collectAll<ImageRefOwner>(kv, KV.imageRefOwners(path))).length;
        adopted = current - recordedOwners > 0;
      }
      await kv.set(KV.imageRefOwners(path), ownerKey, {
        ownerId,
        imageRef: path,
        createdAt: new Date().toISOString(),
      });
      if (!adopted) await kv.set(KV.imageRefs, path, current + 1);
    } catch (error) {
      await kv.delete(KV.imageRefOwners(path), ownerKey).catch(() => {});
      throw error;
    }
    await touchImage(path);
    return adopted ? "adopted" : "incremented";
  });
}

export async function hasRemainingImageReference(kv: StateKV, filePath: string, scan: ImageReferenceScan = createImageReferenceScan(kv)): Promise<boolean> {
  const path = imageRefKey(filePath);
  const owners = await collectAll<ImageRefOwner>(kv, KV.imageRefOwners(path));
  if (owners.length > 0) return true;
  // A row can be deleted without a release (governance delete), so the scan's
  // rows are read again until one still references the image.
  for (const ownerId of await scan.rowOwners(path)) {
    if (await ownerRowReferences(kv, ownerId, path)) return true;
  }
  return false;
}

async function decrementImageRefLocked(
  kv: StateKV,
  sdk: IIIClient,
  filePath: string,
  scan: ImageReferenceScan,
  options: { unlinkUnused?: boolean; ownerReleased?: boolean } = {},
): Promise<void> {
  const current = await getImageRefCount(kv, filePath);
  const owners = options.ownerReleased ? await collectAll<ImageRefOwner>(kv, KV.imageRefOwners(filePath)) : [];
  // After the last owner goes, a count above one is legacy rows or an earlier
  // release whose count write was lost: only rows can tell, so check them.
  if (current > 1 && (!options.ownerReleased || owners.length > 0)) {
    await kv.set(KV.imageRefs, filePath, current - 1);
    return;
  }
  let stillReferenced = true;
  try {
    stillReferenced = owners.length > 0 || (await hasRemainingImageReference(kv, filePath, scan));
  } catch (error) {
    logger.warn("Image reference reconciliation failed; preserving image", {
      imageRef: filePath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (stillReferenced) {
    await kv.set(KV.imageRefs, filePath, Math.max(1, current - 1));
    return;
  }
  await kv.delete(KV.imageEmbeddings, filePath);
  await kv.delete(KV.imageRefs, filePath);
  if (options.unlinkUnused ?? true) {
    const { deletedBytes } = await deleteImage(filePath);
    if (deletedBytes > 0) {
      sdk.trigger({
        function_id: "mem::disk-size-delta",
        payload: { deltaBytes: -deletedBytes },
        action: TriggerAction.Void(),
      });
    }
  }
}

export async function decrementImageRef(kv: StateKV, sdk: IIIClient, filePath: string): Promise<void> {
  const path = imageRefKey(filePath);
  return withKeyedLock(`imgRef:${path}`, () => decrementImageRefLocked(kv, sdk, path, createImageReferenceScan(kv)));
}

/** Throws when rows cannot be read: the caller reports the release as failed and keeps it for a retry. */
async function legacyReleaseContributed(kv: StateKV, filePath: string, scan: ImageReferenceScan): Promise<boolean> {
  const current = await getImageRefCount(kv, filePath);
  if (current === 0) return false;
  const owners = await collectAll<ImageRefOwner>(kv, KV.imageRefOwners(filePath));
  const ownerIds = new Set(owners.map((owner) => owner.ownerId));
  const unrecordedRows = (await scan.rowOwners(filePath)).filter((ownerId) => !ownerIds.has(ownerId)).length;
  return Math.max(0, current - owners.length) > unrecordedRows;
}

export async function removeImageRefOwner(kv: StateKV, ownerId: string, filePath: string): Promise<void> {
  const path = imageRefKey(filePath);
  return withKeyedLock(`imgRef:${path}`, async () => {
    await kv.delete(KV.imageRefOwners(path), imageRefOwnerKey(ownerId));
  });
}

export function withImageOwnerLock<T>(ownerId: string, fn: () => Promise<T>): Promise<T> {
  return withKeyedLock(`imgOwner:${ownerId}`, fn);
}

export async function releaseOwnedImageRef(
  kv: StateKV,
  sdk: IIIClient,
  ownerId: string,
  filePath: string,
  options?: { unlinkUnused?: boolean; ownedOnly?: boolean; scan?: ImageReferenceScan; rowRemoved?: boolean },
): Promise<void> {
  const path = imageRefKey(filePath);
  const scan = options?.scan ?? createImageReferenceScan(kv);
  const release = () => withKeyedLock(`imgRef:${path}`, async () => {
    // A release for a deleted row can run after an import has put the row back
    // with the same image; that owner is live again, so the release is stale.
    if (options?.rowRemoved && (await ownerRowReferences(kv, ownerId, path))) return;
    scan.drop(ownerId, path);
    noteReleased(ownerPathKey(ownerId, path));
    const ownerKey = imageRefOwnerKey(ownerId);
    const owned = Boolean(await kv.get(KV.imageRefOwners(path), ownerKey));
    if (owned) await kv.delete(KV.imageRefOwners(path), ownerKey);
    else if (options?.ownedOnly || !(await legacyReleaseContributed(kv, path, scan))) return;
    await decrementImageRefLocked(kv, sdk, path, scan, { unlinkUnused: options?.unlinkUnused, ownerReleased: owned });
  });
  return options?.rowRemoved ? withImageOwnerLock(ownerId, release) : release();
}

async function recordPendingRelease(kv: StateKV, ownerId: string, filePath: string, pin = false): Promise<void> {
  const path = imageRefKey(filePath);
  const release: ImageRefRelease = { ownerId, imageRef: path, createdAt: new Date().toISOString(), ...(pin ? { pin } : {}) };
  await kv.set(KV.imageRefReleases, imageRefReleaseKey(ownerId, path), release);
}

async function clearPendingRelease(kv: StateKV, ownerId: string, filePath: string): Promise<void> {
  await kv.delete(KV.imageRefReleases, imageRefReleaseKey(ownerId, imageRefKey(filePath)));
}

/** Releases every path, keeping each failed one as a pending release for `retryImageRefReleases`. */
export async function releaseOwnedImageRefs(kv: StateKV, sdk: IIIClient, ownerId: string, filePaths: string[], scan?: ImageReferenceScan): Promise<void> {
  const errors: unknown[] = [];
  for (const filePath of filePaths) {
    try {
      await releaseOwnedImageRef(kv, sdk, ownerId, filePath, { scan, rowRemoved: true });
    } catch (error) {
      errors.push(error);
      await recordPendingRelease(kv, ownerId, filePath).catch((recordError) => {
        logger.warn("Could not record image reference release for retry", {
          ownerId,
          imageRef: filePath,
          error: recordError instanceof Error ? recordError.message : String(recordError),
        });
      });
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Image reference cleanup failed");
}

export async function releaseImageRef(kv: StateKV, sdk: IIIClient, ownerId: string, filePath: string, scan?: ImageReferenceScan): Promise<void> {
  try {
    await releaseOwnedImageRef(kv, sdk, ownerId, filePath, { scan, rowRemoved: true });
  } catch (err) {
    logger.warn("Image reference release failed after delete", {
      ownerId,
      imageRef: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    await recordPendingRelease(kv, ownerId, filePath).catch(() => {});
  }
}

/** A temporary hold on images an import is about to write; recorded first so a crash leaves it reclaimable. */
export async function pinImageRef(kv: StateKV, pinOwnerId: string, filePath: string): Promise<void> {
  activePinOwners.add(pinOwnerId);
  await recordPendingRelease(kv, pinOwnerId, filePath, true);
  await acquireImageRef(kv, pinOwnerId, filePath);
}

export async function unpinImageRef(kv: StateKV, sdk: IIIClient, pinOwnerId: string, filePath: string): Promise<void> {
  await releaseOwnedImageRef(kv, sdk, pinOwnerId, filePath, { unlinkUnused: false, ownedOnly: true });
  await clearPendingRelease(kv, pinOwnerId, filePath);
}

export function endImagePins(pinOwnerId: string): void {
  activePinOwners.delete(pinOwnerId);
}

/** Retries failed releases and reclaims pins left by an import that never finished. */
export async function retryImageRefReleases(kv: StateKV, sdk: IIIClient, now = Date.now()): Promise<void> {
  const releases = await collectAll<ImageRefRelease>(kv, KV.imageRefReleases);
  const scan = createImageReferenceScan(kv);
  for (const release of releases) {
    if (release.pin) {
      if (activePinOwners.has(release.ownerId)) continue;
      if (now - Date.parse(release.createdAt) < PIN_RECLAIM_AFTER_MS) continue;
    }
    try {
      if (release.pin) await unpinImageRef(kv, sdk, release.ownerId, release.imageRef);
      else {
        await releaseOwnedImageRef(kv, sdk, release.ownerId, release.imageRef, { scan, rowRemoved: true });
        await clearPendingRelease(kv, release.ownerId, release.imageRef);
      }
    } catch (error) {
      logger.warn("Image reference release retry failed", {
        ownerId: release.ownerId,
        imageRef: release.imageRef,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
