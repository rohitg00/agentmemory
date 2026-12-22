import { createHash, randomUUID } from "node:crypto";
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
const MAX_RELEASE_MEMORY = 100_000;
const OBS_SCOPE_PREFIX = KV.observations("");
const SCAN_CHUNK_SIZE = 20;
const releasedAt = new Map<string, number>();

function ownerPathKey(ownerId: string, path: string): string {
  return JSON.stringify([ownerId, path]);
}

function noteReleased(key: string): void {
  const now = Date.now();
  releasedAt.delete(key);
  releasedAt.set(key, now);
  for (const [id, at] of releasedAt) {
    if (now - at < RELEASE_MEMORY_MS && releasedAt.size <= MAX_RELEASE_MEMORY) break;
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
 * Which stored rows reference each image, read once and shared across releases
 * in one cleanup. A row whose owner is released after the read no longer
 * counts, whichever cleanup released it, so deleted rows do not keep their
 * images alive; rows added later carry owner records checked before the scan.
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
    const [sessions, memories, groups] = await Promise.all([
      collectAll<Session>(kv, KV.sessions),
      collectAll<Memory>(kv, KV.memories),
      typeof kv.listGroups === "function" ? kv.listGroups() : Promise.resolve<string[]>([]),
    ]);
    for (const memory of memories) add(memoryImageOwner(memory.id), memory);
    const sessionIds = new Set<string>(sessions.map((session) => session.id));
    for (const group of groups) {
      if (group.startsWith(OBS_SCOPE_PREFIX)) {
        const sessionId = group.slice(OBS_SCOPE_PREFIX.length);
        if (sessionId) sessionIds.add(sessionId);
      }
    }
    const ids = [...sessionIds];
    for (let i = 0; i < ids.length; i += SCAN_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SCAN_CHUNK_SIZE);
      const buckets = await Promise.all(
        chunk.map(async (sessionId) => ({
          sessionId,
          observations: await collectAll<CompressedObservation>(kv, KV.observations(sessionId)),
        })),
      );
      for (const { sessionId, observations } of buckets) {
        for (const observation of observations) {
          add(observationImageOwner(sessionId, observation.id), observation);
        }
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

async function listOwnerKeys(kv: StateKV, filePath: string): Promise<string[]> {
  const scope = KV.imageRefOwners(filePath);
  if (typeof kv.listKeys === "function") return kv.listKeys(scope);
  return (await collectAll<ImageRefOwner>(kv, scope)).map((owner) => imageRefOwnerKey(owner.ownerId));
}

async function countImageRefOwners(kv: StateKV, filePath: string): Promise<number> {
  return (await listOwnerKeys(kv, filePath)).length;
}

async function listPinKeys(kv: StateKV, filePath: string): Promise<string[]> {
  const scope = KV.imageRefPins(filePath);
  if (typeof kv.listKeys === "function") return kv.listKeys(scope);
  return (await collectAll<ImageRefRelease>(kv, scope)).map((pin) => imageRefReleaseKey(pin.ownerId, filePath));
}

async function clearEmbeddingOwnerLink(kv: StateKV, filePath: string, releasedOwnerId?: string): Promise<void> {
  if (!releasedOwnerId) return;
  let owner: unknown;
  try {
    owner = JSON.parse(releasedOwnerId);
  } catch {
    return;
  }
  if (!Array.isArray(owner) || owner[0] !== "observation" || owner.length !== 3) return;
  const emb = await kv.get<{ sessionId?: string; observationId?: string }>(KV.imageEmbeddings, filePath);
  if (!emb || emb.sessionId !== owner[1] || emb.observationId !== owner[2]) return;
  const { sessionId: _sessionId, observationId: _observationId, ...rest } = emb;
  await kv.set(KV.imageEmbeddings, filePath, rest);
}

export async function reconcileDeferredEmbeddingLink(kv: StateKV, ownerId: string, filePath: string): Promise<void> {
  const path = imageRefKey(filePath);
  await withKeyedLock(`imgRef:${path}`, async () => {
    if (await ownerRowReferences(kv, ownerId, path)) return;
    await clearEmbeddingOwnerLink(kv, path, ownerId);
  });
}

export async function acquireImageRef(
  kv: StateKV,
  ownerId: string,
  filePath: string,
  options?: { adoptLegacy?: boolean; ensurePresent?: () => Promise<void> | void },
): Promise<ImageRefAcquisition> {
  const path = imageRefKey(filePath);
  return withKeyedLock(`imgRef:${path}`, async () => {
    await options?.ensurePresent?.();
    const ownerKey = imageRefOwnerKey(ownerId);
    if (await kv.get(KV.imageRefOwners(path), ownerKey)) {
      if ((await getImageRefCount(kv, path)) === 0) {
        await kv.set(KV.imageRefs, path, 1);
        await touchImage(path);
      }
      return "existing";
    }
    let adopted = false;
    let ownerWriteAttempted = false;
    let ownerWritten = false;
    let countIncremented = false;
    const owner: ImageRefOwner = {
      ownerId,
      imageRef: path,
      createdAt: new Date().toISOString(),
      token: randomUUID(),
    };
    try {
      const current = await getImageRefCount(kv, path);
      if (options?.adoptLegacy === true) {
        const recordedOwners = await countImageRefOwners(kv, path);
        adopted = current - recordedOwners > 0;
      }
      ownerWriteAttempted = true;
      await kv.set(KV.imageRefOwners(path), ownerKey, owner);
      ownerWritten = true;
      if (!adopted) {
        await kv.set(KV.imageRefs, path, current + 1);
        countIncremented = true;
      }
    } catch (error) {
      if ((ownerWritten || ownerWriteAttempted) && !countIncremented) {
        let shouldRollbackOwner = ownerWritten;
        let uncertainOwner = false;
        if (!ownerWritten) {
          try {
            const persisted = await kv.get<ImageRefOwner>(KV.imageRefOwners(path), ownerKey);
            shouldRollbackOwner = persisted?.token === owner.token;
          } catch {
            uncertainOwner = true;
          }
        }
        if (shouldRollbackOwner) {
          try {
            await kv.delete(KV.imageRefOwners(path), ownerKey);
          } catch (deleteError) {
            logger.warn("Could not roll back failed image owner acquisition", {
              imageRef: path,
              ownerId,
              error: deleteError instanceof Error ? deleteError.message : String(deleteError),
            });
            await recordPendingReleaseLocked(kv, ownerId, path, {
              removeOwnerOnly: true,
              ownerToken: owner.token,
              unlinkUnused: false,
            }).catch((recordError) => {
              logger.warn("Could not record failed image owner rollback for retry", {
                imageRef: path,
                ownerId,
                error: recordError instanceof Error ? recordError.message : String(recordError),
              });
            });
          }
        } else if (uncertainOwner) {
          await recordPendingReleaseLocked(kv, ownerId, path, {
            removeOwnerOnly: true,
            ownerToken: owner.token,
            unlinkUnused: false,
          }).catch((recordError) => {
            logger.warn("Could not record uncertain image owner rollback for retry", {
              imageRef: path,
              ownerId,
              error: recordError instanceof Error ? recordError.message : String(recordError),
            });
          });
        }
      }
      throw error;
    }
    await touchImage(path);
    return adopted ? "adopted" : "incremented";
  });
}

async function hasImagePin(kv: StateKV, filePath: string, ignorePinOwnerId?: string): Promise<boolean> {
  const path = imageRefKey(filePath);
  const pinKeys = await listPinKeys(kv, path);
  if (!ignorePinOwnerId) return pinKeys.length > 0;
  const ignoredKey = imageRefReleaseKey(ignorePinOwnerId, path);
  return pinKeys.some((key) => key !== ignoredKey);
}

async function hasRemainingRowReference(
  kv: StateKV,
  filePath: string,
  scan: ImageReferenceScan = createImageReferenceScan(kv),
): Promise<boolean> {
  const path = imageRefKey(filePath);
  // A row can be deleted without a release, so scanned rows are checked live
  // until one still references the image.
  for (const ownerId of await scan.rowOwners(path)) {
    if (await ownerRowReferences(kv, ownerId, path)) return true;
    scan.drop(ownerId, path);
  }
  return false;
}

export async function inspectImageReference(
  kv: StateKV,
  filePath: string,
  scan: ImageReferenceScan = createImageReferenceScan(kv),
  options?: { ignorePinOwnerId?: string },
): Promise<"referenced" | "pinned" | "none"> {
  const path = imageRefKey(filePath);
  if ((await countImageRefOwners(kv, path)) > 0) return "referenced";
  if (await hasRemainingRowReference(kv, path, scan)) return "referenced";
  if (await hasImagePin(kv, path, options?.ignorePinOwnerId)) return "pinned";
  return "none";
}

export async function hasRemainingImageReference(
  kv: StateKV,
  filePath: string,
  scan: ImageReferenceScan = createImageReferenceScan(kv),
  options?: { ignorePinOwnerId?: string },
): Promise<boolean> {
  const path = imageRefKey(filePath);
  if ((await countImageRefOwners(kv, path)) > 0) return true;
  if (await hasImagePin(kv, path, options?.ignorePinOwnerId)) return true;
  return hasRemainingRowReference(kv, path, scan);
}

async function decrementImageRefLocked(
  kv: StateKV,
  sdk: IIIClient,
  filePath: string,
  scan: ImageReferenceScan,
  options: { unlinkUnused?: boolean; preserveEmbeddings?: boolean; reconcileWhenUnowned?: boolean; releasedOwnerId?: string } = {},
): Promise<void> {
  const current = await getImageRefCount(kv, filePath);
  const ownerCount = await countImageRefOwners(kv, filePath);
  // Keep the count above zero while recorded owners remain (or for legacy
  // refcount-only callers). Once the last owner is gone on an owned release,
  // reconcile against stored rows so an inflated count does not strand a file.
  if (current > 1 && (!options.reconcileWhenUnowned || ownerCount > 0)) {
    await kv.set(KV.imageRefs, filePath, Math.max(ownerCount || 1, current - 1));
    if (!options.preserveEmbeddings) {
      await clearEmbeddingOwnerLink(kv, filePath, options.releasedOwnerId);
    }
    return;
  }
  let hasNonPinReference: boolean;
  let stillReferenced: boolean;
  try {
    hasNonPinReference = ownerCount > 0 || (await hasRemainingRowReference(kv, filePath, scan));
    stillReferenced = hasNonPinReference || (await hasImagePin(kv, filePath));
  } catch (error) {
    logger.warn("Image reference reconciliation failed; preserving image", {
      imageRef: filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  if (stillReferenced) {
    if (hasNonPinReference) {
      await kv.set(KV.imageRefs, filePath, Math.max(ownerCount || 1, current - 1));
    } else if (current > 0) {
      await kv.delete(KV.imageRefs, filePath);
    }
    if (!options.preserveEmbeddings) {
      await clearEmbeddingOwnerLink(kv, filePath, options.releasedOwnerId);
    }
    return;
  }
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
  if (!options.preserveEmbeddings) {
    await kv.delete(KV.imageEmbeddings, filePath);
  }
  await kv.delete(KV.imageRefs, filePath);
}

export async function unlinkUnusedImage(
  kv: StateKV,
  sdk: IIIClient,
  filePath: string,
  scan: ImageReferenceScan = createImageReferenceScan(kv),
): Promise<void> {
  const path = imageRefKey(filePath);
  await withKeyedLock(`imgRef:${path}`, async () => {
    if ((await getImageRefCount(kv, path)) > 0) return;
    if (await hasRemainingImageReference(kv, path, scan)) return;
    const { deletedBytes } = await deleteImage(path);
    if (deletedBytes > 0) {
      sdk.trigger({
        function_id: "mem::disk-size-delta",
        payload: { deltaBytes: -deletedBytes },
        action: TriggerAction.Void(),
      });
    }
    await kv.delete(KV.imageEmbeddings, path);
  });
}

export async function decrementImageRef(kv: StateKV, sdk: IIIClient, filePath: string): Promise<void> {
  const path = imageRefKey(filePath);
  return withKeyedLock(`imgRef:${path}`, () => decrementImageRefLocked(kv, sdk, path, createImageReferenceScan(kv)));
}

/** Throws when rows cannot be read. */
async function legacyReleaseContributed(
  kv: StateKV,
  filePath: string,
  scan: ImageReferenceScan,
  current: number,
): Promise<boolean> {
  if (current === 0) return false;
  const ownerKeys = new Set(await listOwnerKeys(kv, filePath));
  const budget = Math.max(0, current - ownerKeys.size);
  if (budget === 0) return false;
  const candidates = (await scan.rowOwners(filePath)).filter(
    (ownerId) => !ownerKeys.has(imageRefOwnerKey(ownerId)),
  );
  if (candidates.length < budget) return true;
  let unrecordedRows = 0;
  for (const ownerId of candidates) {
    if (await ownerRowReferences(kv, ownerId, filePath)) {
      unrecordedRows++;
      if (unrecordedRows >= budget) return false;
    } else {
      scan.drop(ownerId, filePath);
    }
  }
  return true;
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
  options?: {
    unlinkUnused?: boolean;
    preserveEmbeddings?: boolean;
    ownedOnly?: boolean;
    scan?: ImageReferenceScan;
    rowRemoved?: boolean;
    preserveLiveRow?: boolean;
    pendingAttemptId?: string | null;
  },
): Promise<void> {
  const path = imageRefKey(filePath);
  const scan = options?.scan ?? createImageReferenceScan(kv);
  const release = () => withKeyedLock(`imgRef:${path}`, async () => {
    if (options?.pendingAttemptId !== undefined) {
      const pending = await kv.get<ImageRefRelease>(KV.imageRefReleases, imageRefReleaseKey(ownerId, path));
      if (!pending || (pending.attemptId ?? null) !== options.pendingAttemptId) return;
    }
    // A release for a deleted or rolled-back row can run while the row still
    // references the image (or after an import restored it); keep it live.
    if ((options?.rowRemoved || options?.preserveLiveRow) && (await ownerRowReferences(kv, ownerId, path))) {
      if (options?.pendingAttemptId !== undefined) {
        await clearPendingReleaseLocked(kv, ownerId, path, options.pendingAttemptId);
      }
      return;
    }
    scan.drop(ownerId, path);
    noteReleased(ownerPathKey(ownerId, path));
    const ownerKey = imageRefOwnerKey(ownerId);
    const owner = await kv.get<ImageRefOwner>(KV.imageRefOwners(path), ownerKey);
    let shouldDecrement = true;
    if (owner) {
      await kv.delete(KV.imageRefOwners(path), ownerKey);
    } else if (options?.ownedOnly) {
      shouldDecrement = false;
    } else {
      const current = await getImageRefCount(kv, path);
      if (current > 0 && !(await legacyReleaseContributed(kv, path, scan, current))) {
        shouldDecrement = false;
      }
    }
    if (shouldDecrement) {
      await decrementImageRefLocked(kv, sdk, path, scan, {
        unlinkUnused: options?.unlinkUnused,
        preserveEmbeddings: options?.preserveEmbeddings,
        reconcileWhenUnowned: true,
        releasedOwnerId: ownerId,
      });
    } else if (!options?.preserveEmbeddings && !options?.ownedOnly) {
      await clearEmbeddingOwnerLink(kv, path, ownerId);
    }
    if (options?.pendingAttemptId !== undefined) {
      await clearPendingReleaseLocked(kv, ownerId, path, options.pendingAttemptId);
    }
  });
  return options?.rowRemoved ? withImageOwnerLock(ownerId, release) : release();
}

export async function confirmImageRefOwner(kv: StateKV, ownerId: string, filePath: string): Promise<void> {
  const path = imageRefKey(filePath);
  await withKeyedLock(`imgRef:${path}`, async () => {
    const releaseKey = imageRefReleaseKey(ownerId, path);
    const pending = await kv.get<ImageRefRelease>(KV.imageRefReleases, releaseKey);
    if (!pending) return;
    if (pending.adopted || pending.removeOwnerOnly) {
      const ownerKey = imageRefOwnerKey(ownerId);
      const owner = await kv.get<ImageRefOwner>(KV.imageRefOwners(path), ownerKey);
      if (owner) await kv.set(KV.imageRefOwners(path), ownerKey, { ...owner, token: randomUUID() });
    }
    await kv.delete(KV.imageRefReleases, releaseKey);
  });
}

async function recordPendingReleaseLocked(
  kv: StateKV,
  ownerId: string,
  path: string,
  options: {
    pin?: boolean;
    adopted?: boolean;
    removeOwnerOnly?: boolean;
    ownerToken?: string;
    unlinkUnused?: boolean;
    preserveEmbeddings?: boolean;
  } = {},
): Promise<string> {
  const attemptId = randomUUID();
  const ownerToken = options.ownerToken ?? (options.adopted
    ? (await kv.get<ImageRefOwner>(KV.imageRefOwners(path), imageRefOwnerKey(ownerId)))?.token
    : undefined);
  const releaseKey = imageRefReleaseKey(ownerId, path);
  const release: ImageRefRelease = {
    ownerId,
    imageRef: path,
    createdAt: new Date().toISOString(),
    attemptId,
    ...(options.pin ? { pin: true } : {}),
    ...(options.adopted ? { adopted: true } : {}),
    ...(options.removeOwnerOnly ? { removeOwnerOnly: true } : {}),
    ...(ownerToken ? { ownerToken } : {}),
    ...(options.unlinkUnused === false ? { unlinkUnused: false } : {}),
    ...(options.preserveEmbeddings ? { preserveEmbeddings: true } : {}),
  };
  await kv.set(KV.imageRefReleases, releaseKey, release);
  if (options.pin) {
    try {
      await kv.set(KV.imageRefPins(path), releaseKey, release);
    } catch (err) {
      await kv.delete(KV.imageRefReleases, releaseKey).catch(() => {});
      throw err;
    }
  }
  return attemptId;
}

export async function recordPendingRelease(
  kv: StateKV,
  ownerId: string,
  filePath: string,
  options: {
    pin?: boolean;
    adopted?: boolean;
    removeOwnerOnly?: boolean;
    ownerToken?: string;
    unlinkUnused?: boolean;
    preserveEmbeddings?: boolean;
  } = {},
): Promise<string> {
  const path = imageRefKey(filePath);
  return withKeyedLock(`imgRef:${path}`, () => recordPendingReleaseLocked(kv, ownerId, path, options));
}

async function clearPendingReleaseLocked(
  kv: StateKV,
  ownerId: string,
  path: string,
  expectedAttemptId?: string | null,
): Promise<void> {
  const key = imageRefReleaseKey(ownerId, path);
  if (expectedAttemptId !== undefined) {
    const current = await kv.get<ImageRefRelease>(KV.imageRefReleases, key);
    if (!current || (current.attemptId ?? null) !== expectedAttemptId) return;
  }
  await kv.delete(KV.imageRefReleases, key);
}

export async function clearDeferredReleasePolicy(
  kv: StateKV,
  ownerId: string,
  filePath: string,
  expectedAttemptId: string,
): Promise<void> {
  const path = imageRefKey(filePath);
  await withKeyedLock(`imgRef:${path}`, async () => {
    const key = imageRefReleaseKey(ownerId, path);
    const current = await kv.get<ImageRefRelease>(KV.imageRefReleases, key);
    if (!current || (current.attemptId ?? null) !== expectedAttemptId) return;
    if (current.unlinkUnused !== false && !current.preserveEmbeddings) return;
    const { unlinkUnused: _unlinkUnused, preserveEmbeddings: _preserveEmbeddings, ...rest } = current;
    await kv.set(KV.imageRefReleases, key, rest);
  });
}

/** Releases every path and records each failed release for `retryImageRefReleases` before rethrowing. */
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

export async function releaseImageRef(
  kv: StateKV,
  sdk: IIIClient,
  ownerId: string,
  filePath: string,
  scan?: ImageReferenceScan,
  options?: { unlinkUnused?: boolean; preserveEmbeddings?: boolean },
): Promise<string | undefined> {
  try {
    await releaseOwnedImageRef(kv, sdk, ownerId, filePath, {
      scan,
      rowRemoved: true,
      unlinkUnused: options?.unlinkUnused,
      preserveEmbeddings: options?.preserveEmbeddings,
    });
    return undefined;
  } catch (err) {
    logger.warn("Image reference release failed after delete", {
      ownerId,
      imageRef: filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return recordPendingRelease(kv, ownerId, filePath, {
      ...(options?.unlinkUnused === false ? { unlinkUnused: false } : {}),
      ...(options?.preserveEmbeddings ? { preserveEmbeddings: true } : {}),
    }).catch((recordError) => {
      logger.warn("Could not record image reference release for retry", {
        ownerId,
        imageRef: filePath,
        error: recordError instanceof Error ? recordError.message : String(recordError),
      });
      return undefined;
    });
  }
}

/** A temporary hold on images an import is about to write; recorded as a single pin entry so it cannot drift ref counts. */
export async function pinImageRef(kv: StateKV, pinOwnerId: string, filePath: string): Promise<void> {
  activePinOwners.add(pinOwnerId);
  await recordPendingRelease(kv, pinOwnerId, filePath, { pin: true });
}

export async function unpinImageRef(
  kv: StateKV,
  _sdk: IIIClient,
  pinOwnerId: string,
  filePath: string,
  options?: { scan?: ImageReferenceScan; attemptId?: string | null },
): Promise<void> {
  const path = imageRefKey(filePath);
  const scan = options?.scan ?? createImageReferenceScan(kv);
  await withKeyedLock(`imgRef:${path}`, async () => {
    const releaseKey = imageRefReleaseKey(pinOwnerId, path);
    const pending = await kv.get<ImageRefRelease>(KV.imageRefReleases, releaseKey);
    if (options?.attemptId !== undefined && (!pending || (pending.attemptId ?? null) !== options.attemptId)) {
      return;
    }
    if (pending && (await countImageRefOwners(kv, path)) === 0 && !(await hasRemainingImageReference(kv, path, scan, { ignorePinOwnerId: pinOwnerId }))) {
      await kv.delete(KV.imageEmbeddings, path);
      if ((await getImageRefCount(kv, path)) > 0) {
        await kv.delete(KV.imageRefs, path);
      }
    }
    await kv.delete(KV.imageRefPins(path), releaseKey);
    await clearPendingReleaseLocked(kv, pinOwnerId, path, options?.attemptId);
  });
}

export async function writeOwnedImageRow<T extends { id: string; imageData?: string; imageRef?: string }>(
  kv: StateKV,
  sdk: IIIClient,
  scope: string,
  id: string,
  ownerId: string,
  row: T,
  scan?: ImageReferenceScan,
  options?: { onCommitted?: () => void | Promise<void> },
): Promise<void> {
  let rowWritten = false;
  let confirmError: unknown;
  const stale = await withImageOwnerLock(ownerId, async () => {
    const previous = await kv.get<{ imageData?: string; imageRef?: string }>(scope, id);
    const before = imageReferencePaths(previous);
    const after = imageReferencePaths(row);
    const added: Array<{ path: string; acquisition: ImageRefAcquisition }> = [];
    const existingOwners: string[] = [];
    try {
      for (const path of after) {
        const acquisition = await acquireImageRef(kv, ownerId, path, { adoptLegacy: before.includes(path) });
        if (acquisition !== "existing" || !before.includes(path)) added.push({ path, acquisition });
        if (acquisition === "existing") existingOwners.push(path);
      }
      await kv.set(scope, id, row);
      rowWritten = true;
    } catch (error) {
      for (const item of added) {
        try {
          if (item.acquisition === "adopted") await removeImageRefOwner(kv, ownerId, item.path);
          else await releaseOwnedImageRef(kv, sdk, ownerId, item.path, { unlinkUnused: false, preserveLiveRow: true, scan });
        } catch (releaseError) {
          logger.warn("Could not roll back imported image reference", {
            imageRef: item.path,
            ownerId,
            error: releaseError instanceof Error ? releaseError.message : String(releaseError),
          });
          await recordPendingRelease(kv, ownerId, item.path, {
            adopted: item.acquisition === "adopted",
            unlinkUnused: false,
          }).catch((recordError) => {
            logger.warn("Could not record image reference rollback for retry", {
              imageRef: item.path,
              ownerId,
              error: recordError instanceof Error ? recordError.message : String(recordError),
            });
          });
        }
      }
      throw error;
    }
    for (const path of existingOwners) {
      try {
        await confirmImageRefOwner(kv, ownerId, path);
      } catch (err) {
        confirmError ??= err;
      }
    }
    return before.filter((path) => !after.includes(path));
  });
  if (rowWritten) {
    for (const path of stale) await releaseImageRef(kv, sdk, ownerId, path, scan);
    await options?.onCommitted?.();
  }
  if (confirmError) throw confirmError;
}

export function endImagePins(pinOwnerId: string): void {
  activePinOwners.delete(pinOwnerId);
}

/** Retries failed releases and reclaims pins left by an import that never finished. */
export async function retryImageRefReleases(
  kv: StateKV,
  sdk: IIIClient,
  now = Date.now(),
  scan: ImageReferenceScan = createImageReferenceScan(kv),
): Promise<void> {
  const releases = await collectAll<ImageRefRelease>(kv, KV.imageRefReleases);
  for (const release of releases) {
    if (release.pin) {
      if (activePinOwners.has(release.ownerId)) continue;
      if (now - Date.parse(release.createdAt) < PIN_RECLAIM_AFTER_MS) continue;
    }
    const attemptId = release.attemptId ?? null;
    try {
      if (release.pin) {
        await unpinImageRef(kv, sdk, release.ownerId, release.imageRef, { scan, attemptId });
      } else if (release.removeOwnerOnly) {
        const path = imageRefKey(release.imageRef);
        await withImageOwnerLock(release.ownerId, () =>
          withKeyedLock(`imgRef:${path}`, async () => {
            const releaseKey = imageRefReleaseKey(release.ownerId, path);
            const currentRelease = await kv.get<ImageRefRelease>(KV.imageRefReleases, releaseKey);
            if (!currentRelease || (currentRelease.attemptId ?? null) !== attemptId || !currentRelease.removeOwnerOnly) return;
            const ownerKey = imageRefOwnerKey(release.ownerId);
            const owner = await kv.get<ImageRefOwner>(KV.imageRefOwners(path), ownerKey);
            if (
              owner
              && currentRelease.ownerToken !== undefined
              && owner.token === currentRelease.ownerToken
              && !(await ownerRowReferences(kv, release.ownerId, path))
            ) {
              await kv.delete(KV.imageRefOwners(path), ownerKey);
            }
            await clearPendingReleaseLocked(kv, release.ownerId, path, attemptId);
          }),
        );
      } else if (release.adopted) {
        const path = imageRefKey(release.imageRef);
        await withImageOwnerLock(release.ownerId, () =>
          withKeyedLock(`imgRef:${path}`, async () => {
            const releaseKey = imageRefReleaseKey(release.ownerId, path);
            const currentRelease = await kv.get<ImageRefRelease>(KV.imageRefReleases, releaseKey);
            if (!currentRelease || (currentRelease.attemptId ?? null) !== attemptId || !currentRelease.adopted) return;
            const ownerKey = imageRefOwnerKey(release.ownerId);
            const owner = await kv.get<ImageRefOwner>(KV.imageRefOwners(path), ownerKey);
            const sameOwner = owner && (
              currentRelease.ownerToken !== undefined
                ? owner.token === currentRelease.ownerToken
                : Date.parse(owner.createdAt) <= Date.parse(currentRelease.createdAt)
            );
            if (sameOwner) {
              if (await ownerRowReferences(kv, release.ownerId, path)) {
                await kv.delete(KV.imageRefOwners(path), ownerKey);
              } else {
                await kv.set(KV.imageRefReleases, releaseKey, {
                  ownerId: release.ownerId,
                  imageRef: path,
                  createdAt: currentRelease.createdAt,
                  ...(currentRelease.attemptId ? { attemptId: currentRelease.attemptId } : {}),
                  ...(currentRelease.unlinkUnused === false ? { unlinkUnused: false } : {}),
                  ...(currentRelease.preserveEmbeddings ? { preserveEmbeddings: true } : {}),
                });
                scan.drop(release.ownerId, path);
                noteReleased(ownerPathKey(release.ownerId, path));
                await kv.delete(KV.imageRefOwners(path), ownerKey);
                await decrementImageRefLocked(kv, sdk, path, scan, {
                  unlinkUnused: currentRelease.unlinkUnused,
                  preserveEmbeddings: currentRelease.preserveEmbeddings,
                  reconcileWhenUnowned: true,
                });
              }
            }
            await clearPendingReleaseLocked(kv, release.ownerId, path, attemptId);
          }),
        );
      } else {
        await releaseOwnedImageRef(kv, sdk, release.ownerId, release.imageRef, {
          scan,
          rowRemoved: true,
          unlinkUnused: release.unlinkUnused,
          preserveEmbeddings: release.preserveEmbeddings,
          pendingAttemptId: attemptId,
        });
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
