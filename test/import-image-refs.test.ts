import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, ExportData, Memory } from "../src/types.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE3sAAAAASUVORK5CYII=";
const SESSION = "ses_import_images";
let home: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "am-import-images-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "false");
  vi.stubEnv("AGENTMEMORY_IMAGE_EMBEDDINGS", "false");
  vi.stubEnv("AGENTMEMORY_IMAGE_STORE_MAX_BYTES", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function age(path: string, ageMs = 90_000) {
  const old = new Date(Date.now() - ageMs);
  utimesSync(path, old, old);
}

async function fixture(owners = 1) {
  const images = await import("../src/utils/image-store.js");
  expect(images.IMAGES_DIR.startsWith(home + sep)).toBe(true);
  const { registerObserveFunction } = await import("../src/functions/observe.js");
  const { registerExportImportFunction } = await import("../src/functions/export-import.js");
  const { registerImageQuotaCleanup } = await import("../src/functions/image-quota-cleanup.js");
  const { getImageRefCount } = await import("../src/functions/image-refs.js");
  const sourceKv = mockKV();
  const sourceSdk = mockSdk({ looseTrigger: true });
  registerObserveFunction(sourceSdk as never, sourceKv as never);
  registerExportImportFunction(sourceSdk as never, sourceKv as never);
  for (let i = 0; i < owners; i++) {
    await sourceSdk.trigger("mem::observe", {
      sessionId: SESSION, project: "image-import", cwd: "/work/image-import",
      hookType: "post_tool_use", timestamp: new Date().toISOString(),
      data: { tool_name: "Screenshot", tool_input: { index: i }, image_data: `data:image/png;base64,${PNG}` },
    });
  }
  const data = await sourceSdk.trigger("mem::export", {}) as ExportData;
  const path = data.observations[SESSION][0].imageData!;
  expect(path.startsWith(images.IMAGES_DIR + sep)).toBe(true);
  expect(await getImageRefCount(sourceKv as never, path)).toBe(owners);
  age(path);
  const kv = mockKV();
  const sdk = mockSdk({ looseTrigger: true });
  registerExportImportFunction(sdk as never, kv as never);
  registerImageQuotaCleanup(sdk as never, kv as never);
  return {
    kv, sdk, path, data,
    import: (input = data, strategy: "merge" | "replace" | "skip" = "merge") =>
      sdk.trigger("mem::import", { exportData: structuredClone(input), strategy }),
    cleanup: () => sdk.trigger("mem::image-quota-cleanup", {}),
    count: (image = path) => getImageRefCount(kv as never, image),
    rows: () => kv.list<CompressedObservation>(KV.observations(SESSION)),
    replacement: async () => (await images.saveImageToDisk(`data:image/png;base64,${PNG}\n`)).filePath,
  };
}

it.each(["merge", "replace"] as const)("protects restored images from cleanup after %s import", async (strategy) => {
  const f = await fixture();
  expect(await f.import(f.data, strategy)).toMatchObject({ success: true, observations: 1 });
  expect(await f.count()).toBe(1);
  age(f.path);
  expect(await f.cleanup()).toMatchObject({ evicted: 0 });
  expect(existsSync(f.path)).toBe(true);
  expect((await f.rows())[0].imageData).toBe(f.path);
});

it("counts shared images per owner and does not count duplicate image fields twice", async () => {
  const f = await fixture(2);
  for (const row of f.data.observations[SESSION]) row.imageRef = row.imageData;
  await f.import();
  expect(await f.count()).toBe(2);
});

it("does not double-count repeated merge or skipped records", async () => {
  const f = await fixture();
  await f.import();
  await f.import();
  const skipped = await f.import(f.data, "skip");
  expect(skipped).toMatchObject({ observations: 0 });
  expect(await f.count()).toBe(1);
});

it("preserves files reused by a replace import", async () => {
  const f = await fixture(2);
  await f.import();
  await f.import(f.data, "replace");
  expect(await f.count()).toBe(2);
  expect(existsSync(f.path)).toBe(true);
});


it("preserves a reused image whose legacy owner was never counted", async () => {
  const f = await fixture();
  await f.import();
  for (const key of await f.kv.listKeys(KV.imageRefOwners(f.path))) await f.kv.delete(KV.imageRefOwners(f.path), key);
  await f.kv.delete(KV.imageRefs, f.path);
  expect(await f.count()).toBe(0);
  await f.import(f.data, "replace");
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});


it("repairs a legacy merge owner whose image was never counted", async () => {
  const f = await fixture();
  await f.import();
  for (const key of await f.kv.listKeys(KV.imageRefOwners(f.path))) await f.kv.delete(KV.imageRefOwners(f.path), key);
  await f.kv.delete(KV.imageRefs, f.path);
  expect(await f.count()).toBe(0);
  await f.import(f.data, "merge");
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it("protects a legacy zero-count image still referenced by a memory from quota cleanup", async () => {
  const f = await fixture();
  await f.kv.set(KV.memories, "mem_zero_count_image", {
    id: "mem_zero_count_image", type: "fact", title: "Legacy image", content: "Legacy image",
    concepts: [], files: [], sessionIds: [SESSION], strength: 5, version: 1, isLatest: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), imageData: f.path,
  });
  expect(await f.count()).toBe(0);
  age(f.path);
  expect(await f.cleanup()).toMatchObject({ evicted: 0 });
  expect(existsSync(f.path)).toBe(true);
  expect(await f.count()).toBe(1);
});

it("does not consume an adopted legacy count when a merge write fails", async () => {
  const f = await fixture(2);
  await f.import();
  for (const key of await f.kv.listKeys(KV.imageRefOwners(f.path))) await f.kv.delete(KV.imageRefOwners(f.path), key);
  expect(await f.count()).toBe(2);
  const single = structuredClone(f.data);
  single.observations[SESSION] = [single.observations[SESSION][0]];
  const set = f.kv.set;
  f.kv.set = async (scope, key, row) => {
    if (scope === KV.observations(SESSION)) throw new Error("observation write failed");
    return set(scope, key, row);
  };
  await expect(f.import(single, "merge")).rejects.toThrow("observation write failed");
  expect(await f.count()).toBe(2);
  expect(await f.rows()).toHaveLength(2);
  expect(existsSync(f.path)).toBe(true);
});

it("adopts a healthy legacy count on merge and cleans up after the last owner is forgotten", async () => {
  const f = await fixture();
  await f.import();
  for (const key of await f.kv.listKeys(KV.imageRefOwners(f.path))) await f.kv.delete(KV.imageRefOwners(f.path), key);
  expect(await f.count()).toBe(1);
  await f.import(f.data, "merge");
  expect(await f.count()).toBe(1);
  const { registerRememberFunction } = await import("../src/functions/remember.js");
  registerRememberFunction(f.sdk as never, f.kv as never);
  await f.sdk.trigger({ function_id: "mem::forget", payload: { sessionId: SESSION, observationIds: [f.data.observations[SESSION][0].id] } });
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
});

it("does not delete a counted observation image when forgetting an uncounted legacy memory", async () => {
  const f = await fixture();
  await f.import();
  const { registerRememberFunction } = await import("../src/functions/remember.js");
  registerRememberFunction(f.sdk as never, f.kv as never);
  await f.kv.set(KV.memories, "mem_legacy_uncounted", {
    id: "mem_legacy_uncounted", type: "fact", title: "Legacy image", content: "Legacy image",
    concepts: [], files: [], sessionIds: [SESSION], strength: 5, version: 1, isLatest: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), imageData: f.path,
  });
  await f.sdk.trigger({ function_id: "mem::forget", payload: { memoryId: "mem_legacy_uncounted" } });
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it("accounts for imported memories sharing an observation's image", async () => {
  const f = await fixture();
  const memory: Memory = {
    id: "mem_import_image", type: "fact", title: "Screenshot", content: "Screenshot",
    concepts: [], files: [], sessionIds: [SESSION], strength: 5, version: 1, isLatest: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), imageRef: f.path,
  };
  f.data.memories = [memory];
  await f.import();
  await f.import(f.data, "replace");
  await f.import(f.data, "skip");
  expect(await f.count()).toBe(2);
  expect(existsSync(f.path)).toBe(true);
});

it("releases the previous image only after its owner is replaced", async () => {
  const f = await fixture();
  await f.import();
  const next = await f.replacement();
  const changed = structuredClone(f.data);
  changed.observations[SESSION][0].imageData = next;
  await f.import(changed);
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
  expect(await f.count(next)).toBe(1);
  expect(existsSync(next)).toBe(true);
});

it("releases images belonging only to records removed by replace", async () => {
  const f = await fixture();
  await f.import();
  const empty = { ...f.data, sessions: [], observations: {}, memories: [], summaries: [] };
  await f.import(empty, "replace");
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
});

it.each([false, true])("preserves retained files and counts on a failed write (existing: %s)", async (existing) => {
  const f = await fixture();
  if (existing) await f.import();
  const next = existing ? await f.replacement() : f.path;
  const changed = structuredClone(f.data);
  changed.observations[SESSION][0].imageData = next;
  const set = f.kv.set;
  f.kv.set = async (scope, key, row) => {
    if (scope === KV.observations(SESSION)) throw new Error("observation write failed");
    return set(scope, key, row);
  };
  await expect(f.import(changed)).rejects.toThrow("observation write failed");
  expect(await f.count(next)).toBe(0);
  expect(existsSync(next)).toBe(true);
  expect(await f.count()).toBe(existing ? 1 : 0);
  expect(existsSync(f.path)).toBe(true);
  expect(await f.rows()).toHaveLength(existing ? 1 : 0);
});

it("does not persist a count when quota reconciliation fails", async () => {
  const f = await fixture();
  const listKeys = f.kv.listKeys;
  f.kv.listKeys = async (scope) => {
    if (scope === KV.imageRefOwners(f.path)) throw new Error("owner scan failed");
    return listKeys(scope);
  };
  age(f.path);
  expect(await f.cleanup()).toMatchObject({ evicted: 0 });
  expect(existsSync(f.path)).toBe(true);
  expect(await f.count()).toBe(0);
});

it("indexes committed memories when a later summary write fails", async () => {
  const f = await fixture();
  const memory: Memory = {
    id: "mem_indexed_before_summary_failure", type: "fact", title: "zebrafact", content: "zebrafact",
    concepts: [], files: [], sessionIds: [SESSION], strength: 5, version: 1, isLatest: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  f.data.memories = [memory];
  f.data.summaries = [{ sessionId: SESSION, summary: "summary", createdAt: new Date().toISOString() } as never];
  const set = f.kv.set;
  f.kv.set = async (scope, key, row) => {
    if (scope === KV.summaries) throw new Error("summary write failed");
    return set(scope, key, row);
  };
  await expect(f.import()).rejects.toThrow("summary write failed");
  expect(await f.kv.get(KV.memories, memory.id)).toMatchObject({ id: memory.id });
  const { getSearchIndex } = await import("../src/functions/search.js");
  expect(getSearchIndex().has(memory.id)).toBe(true);
});

it("keeps image ownership when replace cannot delete an old row", async () => {
  const f = await fixture();
  await f.import();
  const remove = f.kv.delete;
  f.kv.delete = async (scope, key) => {
    if (scope === KV.observations(SESSION)) throw new Error("observation delete failed");
    return remove(scope, key);
  };
  await expect(f.import(f.data, "replace")).rejects.toThrow("observation delete failed");
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
  expect(await f.rows()).toHaveLength(1);
});

it("does not overwrite an owner whose previous image references could not be read", async () => {
  const f = await fixture();
  await f.import();
  const get = f.kv.get;
  f.kv.get = async (scope, key) => {
    if (scope === KV.observations(SESSION)) throw new Error("observation read failed");
    return get(scope, key);
  };
  await expect(f.import()).rejects.toThrow("observation read failed");
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it("protects images from cleanup while their imported owner is being written", async () => {
  const f = await fixture();
  const set = f.kv.set;
  f.kv.set = async (scope, key, row) => {
    if (scope === KV.observations(SESSION)) {
      age(f.path);
      expect(await f.cleanup()).toMatchObject({ evicted: 0 });
      expect(existsSync(f.path)).toBe(true);
    }
    return set(scope, key, row);
  };
  await f.import();
  expect(await f.count()).toBe(1);
});

it.each([
  ["observation", "merge"], ["observation", "replace"], ["observation", "skip"],
  ["memory", "merge"], ["memory", "replace"], ["memory", "skip"],
] as const)("rejects duplicate %s owner IDs before any %s writes", async (kind, strategy) => {
  const f = await fixture();
  const next = await f.replacement();
  if (kind === "observation") {
    f.data.observations[SESSION].push({ ...f.data.observations[SESSION][0], imageData: next });
  } else {
    const memory: Memory = {
      id: "mem_duplicate", type: "fact", title: "Image", content: "Image", concepts: [], files: [], sessionIds: [],
      strength: 5, version: 1, isLatest: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), imageRef: f.path,
    };
    f.data.memories = [memory, { ...memory, imageRef: next }];
  }
  expect(await f.import(f.data, strategy)).toMatchObject({ success: false, error: expect.stringMatching(/duplicate.*id/i) });
  expect(await f.rows()).toHaveLength(0);
  expect(await f.kv.list(KV.memories)).toHaveLength(0);
  expect(await f.count()).toBe(0);
  expect(await f.count(next)).toBe(0);
  expect(existsSync(f.path)).toBe(true);
  expect(existsSync(next)).toBe(true);
});

it("keeps an image transferred from an observation to a memory during merge", async () => {
  const f = await fixture();
  const next = await f.replacement();
  f.data.memories = [{
    id: "mem_image_transfer", type: "fact", title: "Screenshot", content: "Screenshot",
    concepts: [], files: [], sessionIds: [SESSION], strength: 5, version: 1, isLatest: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), imageRef: next,
  }];
  await f.import();
  const changed = structuredClone(f.data);
  changed.observations[SESSION][0].imageData = next;
  changed.memories[0].imageRef = f.path;

  expect(await f.import(changed)).toMatchObject({ success: true, observations: 1, memories: 1 });
  expect(await f.count()).toBe(1);
  expect(await f.count(next)).toBe(1);
  expect(existsSync(f.path)).toBe(true);
  expect(existsSync(next)).toBe(true);
  expect(await f.kv.get<Memory>(KV.memories, "mem_image_transfer")).toMatchObject({ imageRef: f.path });
});

it("preserves existing image ownership when a duplicate-ID merge is rejected", async () => {
  const f = await fixture();
  await f.import();
  const next = await f.replacement();
  const first = f.data.observations[SESSION][0];
  f.data.observations[SESSION].push({ ...first, imageData: next }, { ...first });
  expect(await f.import()).toMatchObject({ success: false, error: expect.stringMatching(/duplicate.*id/i) });

  expect(await f.rows()).toMatchObject([{ imageData: f.path }]);
  expect(await f.count()).toBe(1);
  expect(await f.count(next)).toBe(0);
  expect(existsSync(f.path)).toBe(true);
});

it("keeps stored and indexed content unchanged when duplicate owners are rejected", async () => {
  const f = await fixture();
  const first = { ...f.data.observations[SESSION][0], title: "aardvark", narrative: "aardvark" };
  const last = { ...first, title: "zephyr", narrative: "zephyr" };
  f.data.observations[SESSION] = [first];
  await f.import();
  f.data.observations[SESSION] = [first, last];
  expect(await f.import()).toMatchObject({ success: false, error: expect.stringMatching(/duplicate.*id/i) });

  expect(await f.rows()).toMatchObject([{ title: "aardvark" }]);
  const { getSearchIndex } = await import("../src/functions/search.js");
  expect(getSearchIndex().search("zephyr").some((hit) => hit.obsId === first.id)).toBe(false);
  expect(getSearchIndex().search("aardvark").some((hit) => hit.obsId === first.id)).toBe(true);
});

it.each([false, true])("bounds image reservations and cleanup while retaining failed-batch changes (fail: %s)", async (fail) => {
  const f = await fixture();
  const first = f.data.observations[SESSION][0];
  f.data.observations[SESSION] = Array.from({ length: 60 }, (_, i) => ({ ...first, id: `obs_bounded_${i}`, imageData: `/img/bounded-${i}.png` }));
  const get = f.kv.get;
  const set = f.kv.set;
  let inFlight = 0;
  let maxInFlight = 0;
  let ownerWrites = 0;
  const imageOperation = async <T>(operation: () => Promise<T>): Promise<T> => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await operation();
    } finally {
      inFlight--;
    }
  };
  f.kv.get = async (scope, key) =>
    scope === KV.imageRefs || scope === KV.imageRefReleases ? imageOperation(() => get(scope, key)) : get(scope, key);
  f.kv.set = async (scope, key, row) => {
    if (scope === KV.observations(SESSION)) ownerWrites++;
    if (scope !== KV.imageRefs && scope !== KV.imageRefReleases) return set(scope, key, row);
    return imageOperation(async () => {
      if (fail && scope === KV.imageRefReleases && (row as { imageRef?: string })?.imageRef === "/img/bounded-5.png") {
        throw new Error("synthetic reservation failure");
      }
      return set(scope, key, row);
    });
  };
  if (fail) await expect(f.import()).rejects.toThrow("synthetic reservation failure");
  else expect(await f.import()).toMatchObject({ success: true });
  expect(inFlight).toBe(0);
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(20);
  expect(ownerWrites).toBe(fail ? 0 : 60);
  const refs = await f.kv.list<number>(KV.imageRefs);
  expect(refs).toHaveLength(fail ? 0 : 60);
  expect(refs.every((count) => count === 1)).toBe(true);
});

it("waits for the memory mutation lock before importing image owners", async () => {
  const f = await fixture();
  const { withKeyedLock } = await import("../src/state/keyed-mutex.js");
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const mutation = withKeyedLock("mem:remember", async () => { entered(); await gate; });
  await ready;
  const importing = f.import();
  try {
    await new Promise((resolve) => setImmediate(resolve));
    expect(await f.rows()).toHaveLength(0);
    expect(await f.count()).toBe(0);
  } finally {
    release();
    await mutation;
    await importing;
  }
  expect(await f.rows()).toHaveLength(1);
  expect(await f.count()).toBe(1);
});

it("refreshes the session deletion set after a queued replace acquires the lock", async () => {
  const f = await fixture();
  const { withKeyedLock } = await import("../src/state/keyed-mutex.js");
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const mutation = withKeyedLock("mem:remember", async () => { entered(); await gate; });
  await ready;
  const dataFor = (id: string): ExportData => ({
    ...structuredClone(f.data),
    sessions: [{ ...f.data.sessions[0], id }],
    observations: { [id]: [{ ...f.data.observations[SESSION][0], id: `obs_${id}`, sessionId: id }] },
  });
  const importing = Promise.all([
    f.import(dataFor("ses_left"), "replace"),
    f.import(dataFor("ses_right"), "replace"),
  ]);
  try {
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    release();
    await mutation;
    await importing;
  }
  expect((await f.kv.list<{ id: string }>(KV.sessions)).map((session) => session.id)).toEqual(["ses_right"]);
  expect(await f.kv.list(KV.observations("ses_left"))).toEqual([]);
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it.each([null, "", "overwrite", 1, {}, ["replace"]])("rejects an invalid import strategy before changing image ownership: %j", async (strategy) => {
  const f = await fixture();
  expect(await f.import(f.data, strategy as never)).toMatchObject({ success: false, error: "strategy must be merge, replace, or skip" });
  expect(await f.rows()).toHaveLength(0);
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(true);
});

async function forgetter(f: Awaited<ReturnType<typeof fixture>>) {
  const { registerRememberFunction } = await import("../src/functions/remember.js");
  registerRememberFunction(f.sdk as never, f.kv as never);
  return (payload: Record<string, unknown>) => f.sdk.trigger({ function_id: "mem::forget", payload }) as Promise<Record<string, unknown>>;
}

async function dropOwners(f: Awaited<ReturnType<typeof fixture>>) {
  for (const key of await f.kv.listKeys(KV.imageRefOwners(f.path))) await f.kv.delete(KV.imageRefOwners(f.path), key);
}

it("leaves image accounting alone for rows a skip import does not write", async () => {
  const f = await fixture();
  await f.import();
  await dropOwners(f);
  await f.kv.delete(KV.imageRefs, f.path);
  expect(await f.import(f.data, "skip")).toMatchObject({ observations: 0 });
  expect(await f.count()).toBe(0);
});

it("keeps a session reachable while replace cannot delete one of its observations", async () => {
  const f = await fixture(2);
  await f.import();
  const [counted, legacy] = f.data.observations[SESSION];
  const { observationImageOwner, removeImageRefOwner } = await import("../src/functions/image-refs.js");
  await removeImageRefOwner(f.kv as never, observationImageOwner(SESSION, legacy.id), f.path);
  await f.kv.set(KV.imageRefs, f.path, 1);
  const empty = { ...structuredClone(f.data), sessions: [], observations: {}, memories: [], summaries: [] };
  const remove = f.kv.delete;
  f.kv.delete = async (scope, key) => {
    if (scope === KV.observations(SESSION) && key === legacy.id) throw new Error("legacy delete failed");
    return remove(scope, key);
  };
  await expect(f.import(empty, "replace")).rejects.toThrow("legacy delete failed");
  expect(await f.kv.get(KV.sessions, SESSION)).not.toBeNull();
  expect(await f.kv.get(KV.observations(SESSION), counted.id)).toBeNull();
  expect(existsSync(f.path)).toBe(true);
  expect(await f.count()).toBe(1);
});

it("indexes memories written before a sibling's previous-owner read fails", async () => {
  const f = await fixture();
  const memory = (id: string, title: string): Memory => ({
    id, type: "fact", title, content: title, concepts: [], files: [], sessionIds: [SESSION], strength: 5,
    version: 1, isLatest: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  f.data.memories = [memory("mem_written_first", "quokkafact"), memory("mem_read_fails", "wombatfact")];
  const get = f.kv.get;
  f.kv.get = async (scope, key) => {
    if (scope === KV.memories && key === "mem_read_fails") throw new Error("previous owner read failed");
    return get(scope, key);
  };
  await expect(f.import()).rejects.toThrow("previous owner read failed");
  expect(await get(KV.memories, "mem_written_first")).toMatchObject({ id: "mem_written_first" });
  const { getSearchIndex } = await import("../src/functions/search.js");
  expect(getSearchIndex().has("mem_written_first")).toBe(true);
});

it("reclaims an import pin left behind by a process that stopped, but not a fresh one", async () => {
  const f = await fixture();
  const { endImagePins, pinImageRef } = await import("../src/functions/image-refs.js");
  await pinImageRef(f.kv as never, "import_pin_fresh", f.path);
  endImagePins("import_pin_fresh");
  expect(await f.cleanup()).toMatchObject({ evicted: 0 });
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(true);

  for (const key of await f.kv.listKeys(KV.imageRefReleases)) {
    const release = await f.kv.get<Record<string, unknown>>(KV.imageRefReleases, key);
    await f.kv.set(KV.imageRefReleases, key, { ...release, createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
  }
  age(f.path);
  await f.cleanup();
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("counts two spellings of one managed image under one key", async () => {
  const f = await fixture();
  await f.import();
  const dotted = structuredClone(f.data);
  dotted.observations[SESSION][0].imageData = f.path.replace(`${sep}images${sep}`, `${sep}images${sep}.${sep}`);
  expect(dotted.observations[SESSION][0].imageData).not.toBe(f.path);
  await f.import(dotted, "merge");
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it("gives the same observation id in two sessions separate image owners", async () => {
  const f = await fixture();
  const row = f.data.observations[SESSION][0];
  f.data.observations.ses_other_bucket = [structuredClone(row)];
  await f.import();
  expect(await f.count()).toBe(2);
  const forget = await forgetter(f);
  await forget({ sessionId: "ses_other_bucket", observationIds: [row.id] });
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it("reads stored rows once when forgetting a session's images", async () => {
  const f = await fixture();
  const first = f.data.observations[SESSION][0];
  const paths = [f.path, await f.replacement(), (await (await import("../src/utils/image-store.js")).saveImageToDisk(`data:image/png;base64,${PNG}\n\n`)).filePath];
  expect(new Set(paths).size).toBe(3);
  f.data.observations[SESSION] = paths.map((imageData, i) => ({ ...first, id: `obs_scan_${i}`, imageData }));
  await f.import();
  const forget = await forgetter(f);
  const list = f.kv.list;
  let sessionReads = 0;
  f.kv.list = async (scope) => {
    if (scope === KV.sessions) sessionReads++;
    return list(scope);
  };
  await forget({ sessionId: SESSION });
  expect(sessionReads).toBe(1);
  for (const path of paths) expect(existsSync(path)).toBe(false);
});

it("recovers a count whose decrement was lost once the last owner is released", async () => {
  const f = await fixture(2);
  await f.import();
  expect(await f.count()).toBe(2);
  const [a, b] = f.data.observations[SESSION];
  const forget = await forgetter(f);
  const set = f.kv.set;
  f.kv.set = async (scope, key, row) => {
    if (scope === KV.imageRefs) throw new Error("count write failed");
    return set(scope, key, row);
  };
  expect(await forget({ sessionId: SESSION, observationIds: [a.id] })).toMatchObject({ cleanupFailed: 1 });
  f.kv.set = set;
  expect(await f.count()).toBe(2);
  await forget({ sessionId: SESSION, observationIds: [b.id] });
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
});

it("reports a failed legacy reconciliation and retries it later", async () => {
  const f = await fixture();
  await f.import();
  await dropOwners(f);
  expect(await f.count()).toBe(1);
  const forget = await forgetter(f);
  const list = f.kv.list;
  f.kv.list = async (scope) => {
    if (scope === KV.sessions) throw new Error("session scan failed");
    return list(scope);
  };
  const id = f.data.observations[SESSION][0].id;
  expect(await forget({ sessionId: SESSION, observationIds: [id] })).toMatchObject({ cleanupFailed: 1 });
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
  expect(await list(KV.imageRefReleases)).toHaveLength(1);
  f.kv.list = list;
  await f.cleanup();
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
  expect(await list(KV.imageRefReleases)).toEqual([]);
});

async function failOwnerRelease(f: Awaited<ReturnType<typeof fixture>>) {
  const forget = await forgetter(f);
  const remove = f.kv.delete;
  f.kv.delete = async (scope, key) => {
    if (scope === KV.imageRefOwners(f.path)) throw new Error("owner delete failed");
    return remove(scope, key);
  };
  const row = f.data.observations[SESSION][0];
  await forget({ sessionId: SESSION, observationIds: [row.id] });
  f.kv.delete = remove;
  expect(await f.kv.list(KV.imageRefReleases)).toHaveLength(1);
  return row;
}

it("drops a pending release once its owner's row is back with the same image", async () => {
  const f = await fixture();
  await f.import();
  const row = await failOwnerRelease(f);
  await f.kv.set(KV.observations(SESSION), row.id, row);
  age(f.path);
  await f.cleanup();
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("pins incoming images before retrying pending releases on import", async () => {
  const f = await fixture();
  await f.import();
  await failOwnerRelease(f);
  expect(await f.import()).toMatchObject({ success: true, observations: 1 });
  expect(existsSync(f.path)).toBe(true);
  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("does not count a row released by another cleanup after a shared scan read it", async () => {
  const f = await fixture();
  await f.import();
  const { createImageReferenceScan } = await import("../src/functions/image-refs.js");
  const scan = createImageReferenceScan(f.kv as never);
  expect(await scan.rowOwners(f.path)).toHaveLength(1);
  const forget = await forgetter(f);
  await forget({ sessionId: SESSION, observationIds: [f.data.observations[SESSION][0].id] });
  expect(await scan.rowOwners(f.path)).toEqual([]);
});

it("hides a released owner from older scans only for the image it released", async () => {
  const f = await fixture();
  const second = await f.replacement();
  const row = f.data.observations[SESSION][0];
  row.imageRef = second;
  await f.import();
  const { createImageReferenceScan, observationImageOwner, releaseOwnedImageRef } = await import("../src/functions/image-refs.js");
  const scan = createImageReferenceScan(f.kv as never);
  const owner = observationImageOwner(SESSION, row.id);
  expect(await scan.rowOwners(f.path)).toEqual([owner]);
  await releaseOwnedImageRef(f.kv as never, f.sdk as never, owner, second, { unlinkUnused: false });
  expect(await scan.rowOwners(second)).toEqual([]);
  expect(await scan.rowOwners(f.path)).toEqual([owner]);
});

it("does not keep an image for a row deleted without a release after the scan", async () => {
  const f = await fixture();
  await f.import();
  await dropOwners(f);
  const { createImageReferenceScan, hasRemainingImageReference } = await import("../src/functions/image-refs.js");
  const scan = createImageReferenceScan(f.kv as never);
  expect(await hasRemainingImageReference(f.kv as never, f.path, scan)).toBe(true);
  await f.kv.delete(KV.observations(SESSION), f.data.observations[SESSION][0].id);
  expect(await hasRemainingImageReference(f.kv as never, f.path, scan)).toBe(false);
});

it("keeps a restored memory's image when cleanup releases its deleted row before kv.set finishes", async () => {
  const f = await fixture();
  const { createImageReferenceScan, memoryImageOwner, releaseImageRef } = await import("../src/functions/image-refs.js");
  const makeMem = (id: string, forgetAfter?: string): Memory => ({
    id, type: "fact", title: id, content: id, concepts: [], files: [], sessionIds: [],
    strength: 5, version: 1, isLatest: true,
    createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z",
    imageRef: f.path, ...(forgetAfter ? { forgetAfter } : {}),
  });
  const seed: ExportData = {
    ...structuredClone(f.data), sessions: [], observations: {}, summaries: [],
    memories: [makeMem("mem_restored", "2020-01-01T00:00:00.000Z"), makeMem("mem_other", "2020-01-01T00:00:00.000Z")],
  };
  await f.import(seed);
  expect(await f.count()).toBe(2);

  // Shared scan loaded before the delete, matching a single cleanup run.
  const scan = createImageReferenceScan(f.kv as never);
  expect(await scan.rowOwners(f.path)).toHaveLength(2);

  // Delete mem_restored as cleanup does before releasing its image outside the remember lock.
  await f.kv.delete(KV.memories, "mem_restored");

  // Restore mem_restored while pausing right after acquireImageRef returns "existing" and before kv.set writes.
  let staleRelease!: Promise<void>;
  const restore: ExportData = { ...seed, memories: [makeMem("mem_restored")] };
  const set = f.kv.set;
  f.kv.set = async (scope, key, row) => {
    if (scope === KV.memories && key === "mem_restored") {
      staleRelease = releaseImageRef(f.kv as never, f.sdk as never, memoryImageOwner("mem_restored"), f.path, scan);
    }
    return set(scope, key, row);
  };
  await f.import(restore, "merge");
  f.kv.set = set;
  await staleRelease;

  // Releasing the other owner in the same run must keep the image alive for mem_restored.
  await f.kv.delete(KV.memories, "mem_other");
  await releaseImageRef(f.kv as never, f.sdk as never, memoryImageOwner("mem_other"), f.path, scan);
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
  expect(await f.kv.get<Memory>(KV.memories, "mem_restored")).toMatchObject({ imageRef: f.path });
});

it("releases an old low-value observation image during auto-forget", async () => {
  const f = await fixture();
  const { registerAutoForgetFunction } = await import("../src/functions/auto-forget.js");
  registerAutoForgetFunction(f.sdk as never, f.kv as never);
  f.data.observations[SESSION][0].timestamp = "2020-01-01T00:00:00.000Z";
  f.data.observations[SESSION][0].importance = 1;
  await f.import();
  expect(await f.count()).toBe(1);

  const result = await f.sdk.trigger("mem::auto-forget", {}) as { lowValueObs: string[] };
  expect(result.lowValueObs).toEqual([f.data.observations[SESSION][0].id]);
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
});

it("keeps a shared image alive when a sessionless legacy observation bucket still references it", async () => {
  const f = await fixture();
  const memory: Memory = {
    id: "mem_counted_only", type: "fact", title: "Counted", content: "Counted",
    concepts: [], files: [], sessionIds: [], strength: 5, version: 1, isLatest: true,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    imageRef: f.path,
  };
  await f.import({ ...structuredClone(f.data), sessions: [], observations: {}, summaries: [], memories: [memory] });
  await f.kv.set(KV.observations("orphan_session"), "obs_orphan", {
    ...f.data.observations[SESSION][0], id: "obs_orphan", sessionId: "orphan_session", imageData: f.path,
  });
  const forget = await forgetter(f);
  await forget({ memoryId: memory.id });
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it("queues a pending release when reconciliation fails during an owned release and succeeds on retry", async () => {
  const f = await fixture();
  await f.import();
  const forget = await forgetter(f);
  const list = f.kv.list;
  f.kv.list = async (scope) => {
    if (scope === KV.sessions) throw new Error("scan down");
    return list(scope);
  };
  const id = f.data.observations[SESSION][0].id;
  expect(await forget({ sessionId: SESSION, observationIds: [id] })).toMatchObject({ cleanupFailed: 1 });
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
  expect(await list(KV.imageRefReleases)).toHaveLength(1);
  f.kv.list = list;
  await f.cleanup();
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
  expect(await list(KV.imageRefReleases)).toEqual([]);
});

it("unlinks an uncounted legacy image when its last owner is deleted at count zero", async () => {
  const f = await fixture();
  const row = f.data.observations[SESSION][0];
  await f.kv.set(KV.sessions, SESSION, f.data.sessions[0]);
  await f.kv.set(KV.observations(SESSION), row.id, row);
  expect(await f.count()).toBe(0);
  const forget = await forgetter(f);
  await forget({ sessionId: SESSION, observationIds: [row.id] });
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
});

it("finishes clearing an unreferenced pin count on retry if count delete failed during unpin", async () => {
  const f = await fixture();
  const { endImagePins, pinImageRef, retryImageRefReleases, unpinImageRef } = await import("../src/functions/image-refs.js");
  const pinOwner = "import_pin_partial";
  await pinImageRef(f.kv as never, pinOwner, f.path);
  // Simulate a count held at 1 while the pin was active (e.g. after quota repair or owner removal).
  await f.kv.set(KV.imageRefs, f.path, 1);

  const remove = f.kv.delete;
  f.kv.delete = async (scope, key) => {
    if (scope === KV.imageRefs) throw new Error("count delete failed");
    return remove(scope, key);
  };
  await expect(unpinImageRef(f.kv as never, f.sdk as never, pinOwner, f.path)).rejects.toThrow("count delete failed");
  f.kv.delete = remove;
  endImagePins(pinOwner);

  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefReleases)).toHaveLength(1);

  await retryImageRefReleases(f.kv as never, f.sdk as never, Date.now() + 20 * 60 * 1000);
  expect(await f.count()).toBe(0);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
  expect(existsSync(f.path)).toBe(true);
});

it("does not clear a newer pending release recorded while an older retry is finishing", async () => {
  const f = await fixture();
  const { observationImageOwner, recordPendingRelease, retryImageRefReleases } = await import("../src/functions/image-refs.js");
  const ownerId = observationImageOwner(SESSION, f.data.observations[SESSION][0].id);
  await recordPendingRelease(f.kv as never, ownerId, f.path);

  const baseGet = f.kv.get;
  let reRecorded = false;
  f.kv.get = async (scope, key) => {
    const value = await baseGet(scope, key);
    if (!reRecorded && scope === KV.imageRefReleases) {
      reRecorded = true;
      const newer = { ...(value as Record<string, unknown>), attemptId: "newer-attempt" };
      await f.kv.set(scope, key, newer);
      return newer as never;
    }
    return value;
  };
  await retryImageRefReleases(f.kv as never, f.sdk as never);
  f.kv.get = baseGet;
  const remaining = await f.kv.list<{ attemptId?: string }>(KV.imageRefReleases);
  expect(remaining).toHaveLength(1);
  expect(remaining[0].attemptId).toBe("newer-attempt");
});

it("records a pending release when import rollback fails and clears it on retry", async () => {
  const f = await fixture();
  const baseSet = f.kv.set;
  const baseDelete = f.kv.delete;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.observations(SESSION)) throw new Error("obs write failed");
    return baseSet(scope, key, value);
  };
  f.kv.delete = async (scope, key) => {
    if (scope === KV.imageRefOwners(f.path) && (await f.kv.get<{ ownerId?: string }>(scope, key))?.ownerId?.startsWith('["observation"')) {
      throw new Error("rollback owner delete failed");
    }
    return baseDelete(scope, key);
  };
  await expect(f.import()).rejects.toThrow("obs write failed");
  f.kv.set = baseSet;
  f.kv.delete = baseDelete;

  expect(await f.kv.list(KV.imageRefReleases)).toHaveLength(1);
  await f.cleanup();
  expect(await f.count()).toBe(0);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("does not run pending release retries when replace preflight reads fail", async () => {
  const f = await fixture();
  const { observationImageOwner, recordPendingRelease } = await import("../src/functions/image-refs.js");
  await recordPendingRelease(f.kv as never, observationImageOwner(SESSION, "stale_obs"), f.path);
  const empty: ExportData = { ...structuredClone(f.data), sessions: [], observations: {}, memories: [], summaries: [] };
  const baseList = f.kv.list;
  f.kv.list = async (scope) => {
    if (scope === KV.summaries) throw new Error("preflight read failed");
    return baseList(scope);
  };
  await expect(f.import(empty, "replace")).rejects.toThrow("preflight read failed");
  f.kv.list = baseList;
  expect(await f.kv.list(KV.imageRefReleases)).toHaveLength(1);
  expect(existsSync(f.path)).toBe(true);
});

it("keeps count and queues retry when unlinking an unused image fails with a filesystem error", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const f = await fixture();
  await f.import();
  const dir = dirname(f.path);
  const forget = await forgetter(f);
  chmodSync(dir, 0o555);
  try {
    const id = f.data.observations[SESSION][0].id;
    expect(await forget({ sessionId: SESSION, observationIds: [id] })).toMatchObject({ cleanupFailed: 1 });
    expect(await f.count()).toBe(1);
    expect(existsSync(f.path)).toBe(true);
    expect(await f.kv.list(KV.imageRefReleases)).toHaveLength(1);
  } finally {
    chmodSync(dir, 0o755);
  }
  await f.cleanup();
  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("releases memory images on governance delete and governance bulk delete", async () => {
  const f = await fixture();
  const second = await f.replacement();
  const { registerGovernanceFunction } = await import("../src/functions/governance.js");
  registerGovernanceFunction(f.sdk as never, f.kv as never);
  const makeMem = (id: string, imageRef: string): Memory => ({
    id, type: "fact", title: id, content: id, concepts: [], files: [], sessionIds: [],
    strength: 2, version: 1, isLatest: true, project: "gov-proj",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", imageRef,
  });
  await f.import({
    ...structuredClone(f.data), sessions: [], observations: {}, summaries: [],
    memories: [makeMem("mem_gov_single", f.path), makeMem("mem_gov_bulk", second)],
  });
  expect(await f.count(f.path)).toBe(1);
  expect(await f.count(second)).toBe(1);

  await f.sdk.trigger("mem::governance-delete", { memoryIds: ["mem_gov_single"] });
  expect(await f.count(f.path)).toBe(0);
  expect(existsSync(f.path)).toBe(false);

  await f.sdk.trigger("mem::governance-bulk", { project: "gov-proj" });
  expect(await f.count(second)).toBe(0);
  expect(existsSync(second)).toBe(false);
});

it("publishes imported observation keywords inside locks and prevents stale vector resurrection", async () => {
  const f = await fixture();
  const { getSearchIndex, setEmbeddingProvider, setVectorIndex, vectorIndexRemove } = await import("../src/functions/search.js");
  const { VectorIndex } = await import("../src/state/vector-index.js");
  getSearchIndex().clear();
  const vectors = new VectorIndex();
  setVectorIndex(vectors);
  const obs = f.data.observations[SESSION][0];
  obs.title = "uniquerainbowtoken";
  obs.narrative = "uniquerainbowtoken narrative";

  let releaseEmbed!: (vecs: Float32Array[]) => void;
  let enteredEmbed!: () => void;
  const entered = new Promise<void>((r) => { enteredEmbed = r; });
  setEmbeddingProvider({
    name: "test",
    dimensions: 2,
    embed: async () => new Float32Array([1, 0]),
    embedBatch: async () => {
      enteredEmbed();
      return new Promise<Float32Array[]>((r) => { releaseEmbed = r; });
    },
  });

  try {
    const importing = f.import();
    await entered;
    expect(getSearchIndex().search("uniquerainbowtoken").map((r) => r.obsId)).toEqual([obs.id]);
    getSearchIndex().remove(obs.id);
    vectorIndexRemove(obs.id);
    releaseEmbed([new Float32Array([1, 0])]);
    await importing;
    expect(getSearchIndex().has(obs.id)).toBe(false);
    expect(vectors.has(obs.id)).toBe(false);
  } finally {
    getSearchIndex().clear();
    setVectorIndex(null);
    setEmbeddingProvider(null);
  }
});

it("re-creates a deduped image file if a concurrent release unlinks it before observe acquires its ref", async () => {
  const f = await fixture();
  await f.import();
  const { registerObserveFunction } = await import("../src/functions/observe.js");
  const { observationImageOwner, releaseImageRef } = await import("../src/functions/image-refs.js");
  registerObserveFunction(f.sdk as never, f.kv as never);

  const oldObs = f.data.observations[SESSION][0];
  await f.kv.delete(KV.observations(SESSION), oldObs.id);

  const deltaBytes: number[] = [];
  const origTrigger = f.sdk.trigger.bind(f.sdk);
  f.sdk.trigger = (async (idOrInput: unknown, payload?: unknown) => {
    if (typeof idOrInput === "object" && idOrInput && (idOrInput as { function_id?: string }).function_id === "mem::disk-size-delta") {
      deltaBytes.push((idOrInput as { payload?: { deltaBytes?: number } }).payload?.deltaBytes ?? 0);
      return {};
    }
    return origTrigger(idOrInput as never, payload);
  }) as typeof f.sdk.trigger;

  // Pause the old release inside the image lock so observe performs its initial
  // deduplicating save (seeing the file present, bytesWritten=0) and then waits
  // on the image lock while the old release unlinks the file.
  let releaseEnteredLock!: () => void;
  let resumeRelease!: () => void;
  const lockEntered = new Promise<void>((r) => { releaseEnteredLock = r; });
  const canResume = new Promise<void>((r) => { resumeRelease = r; });
  let observeReadyForLock!: () => void;
  const observeQueued = new Promise<void>((r) => { observeReadyForLock = r; });
  const baseGet = f.kv.get;
  const baseList = f.kv.list;
  const baseDelete = f.kv.delete;
  let paused = false;
  let unlinkedWhileObserveWaited = false;

  f.kv.get = async (scope, key) => {
    if (!paused && scope === KV.imageRefOwners(f.path)) {
      paused = true;
      releaseEnteredLock();
      await canResume;
    }
    return baseGet(scope, key);
  };
  f.kv.list = async (scope) => {
    const out = await baseList(scope);
    if (scope === KV.observations("ses_new_owner")) observeReadyForLock();
    return out;
  };
  f.kv.delete = async (scope, key) => {
    if (scope === KV.imageRefs && key === f.path) unlinkedWhileObserveWaited = !existsSync(f.path);
    return baseDelete(scope, key);
  };

  const releasing = releaseImageRef(f.kv as never, f.sdk as never, observationImageOwner(SESSION, oldObs.id), f.path);
  await lockEntered;
  expect(existsSync(f.path)).toBe(true);

  const observing = f.sdk.trigger("mem::observe", {
    sessionId: "ses_new_owner", project: "image-import", cwd: "/work/image-import",
    hookType: "post_tool_use", timestamp: new Date().toISOString(),
    data: { tool_name: "Screenshot", tool_input: { index: 99 }, image_data: `data:image/png;base64,${PNG}` },
  });
  await observeQueued;
  // Let observe run saveImageToDisk (dedup hit -> 0 bytes) and queue on imgRef lock.
  await new Promise((r) => setTimeout(r, 10));
  resumeRelease();

  await Promise.all([releasing, observing]);
  f.kv.get = baseGet;
  f.kv.list = baseList;
  f.kv.delete = baseDelete;

  expect(unlinkedWhileObserveWaited).toBe(true);
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
  expect(deltaBytes.some((d) => d > 0)).toBe(true);
});

it("retries a failed adopted-owner rollback without decrementing legacy count and preserves a later successful import", async () => {
  const f = await fixture();
  const row = f.data.observations[SESSION][0];
  await f.kv.set(KV.sessions, SESSION, f.data.sessions[0]);
  await f.kv.set(KV.observations(SESSION), row.id, row);
  await f.kv.set(KV.imageRefs, f.path, 1);

  const baseSet = f.kv.set;
  const baseDelete = f.kv.delete;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.observations(SESSION)) throw new Error("obs overwrite failed");
    return baseSet(scope, key, value);
  };
  f.kv.delete = async (scope, key) => {
    if (scope === KV.imageRefOwners(f.path) && (await f.kv.get<{ ownerId?: string }>(scope, key))?.ownerId?.startsWith('["observation"')) {
      throw new Error("adopted owner delete failed");
    }
    return baseDelete(scope, key);
  };
  await expect(f.import()).rejects.toThrow("obs overwrite failed");
  f.kv.set = baseSet;
  f.kv.delete = baseDelete;

  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefOwners(f.path))).toHaveLength(1);
  expect(await f.kv.list(KV.imageRefReleases)).toHaveLength(1);

  // Retry before any later import removes adopted owner while keeping legacy count at 1.
  await f.cleanup();
  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefOwners(f.path))).toEqual([]);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
  expect(existsSync(f.path)).toBe(true);

  // Fail again, then succeed in a later import before retry runs; owner must stay recorded.
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.observations(SESSION)) throw new Error("obs overwrite failed again");
    return baseSet(scope, key, value);
  };
  f.kv.delete = async (scope, key) => {
    if (scope === KV.imageRefOwners(f.path) && (await f.kv.get<{ ownerId?: string }>(scope, key))?.ownerId?.startsWith('["observation"')) {
      throw new Error("adopted owner delete failed again");
    }
    return baseDelete(scope, key);
  };
  await expect(f.import()).rejects.toThrow("obs overwrite failed again");
  f.kv.set = baseSet;

  const ownersBeforeReuse = await f.kv.list<{ ownerId: string; token?: string; createdAt: string }>(KV.imageRefOwners(f.path));
  expect(ownersBeforeReuse).toHaveLength(1);
  const priorToken = ownersBeforeReuse[0].token;
  const priorCreatedAt = ownersBeforeReuse[0].createdAt;

  // Keep the adopted-owner delete fault active through pre-write retry so the import reuses the pending owner.
  await f.import();
  const ownersAfterReuse = await f.kv.list<{ ownerId: string; token?: string; createdAt: string }>(KV.imageRefOwners(f.path));
  expect(ownersAfterReuse).toHaveLength(1);
  expect(ownersAfterReuse[0].createdAt).toBe(priorCreatedAt);
  expect(ownersAfterReuse[0].token).not.toBe(priorToken);

  f.kv.delete = baseDelete;
  await f.cleanup();
  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefOwners(f.path))).toHaveLength(1);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("fails the import if confirming a reused adopted owner fails after pre-write retry failure", async () => {
  const f = await fixture();
  const row = f.data.observations[SESSION][0];
  await f.kv.set(KV.sessions, SESSION, f.data.sessions[0]);
  await f.kv.set(KV.observations(SESSION), row.id, row);
  await f.kv.set(KV.imageRefs, f.path, 1);

  const baseSet = f.kv.set;
  const baseDelete = f.kv.delete;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.observations(SESSION)) throw new Error("obs overwrite failed");
    return baseSet(scope, key, value);
  };
  f.kv.delete = async (scope, key) => {
    if (scope === KV.imageRefOwners(f.path)) throw new Error("adopted owner delete failed");
    return baseDelete(scope, key);
  };
  await expect(f.import()).rejects.toThrow("obs overwrite failed");

  // Keep pre-write owner delete failing AND fail confirmImageRefOwner token rotation.
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.imageRefOwners(f.path)) throw new Error("confirm token write failed");
    return baseSet(scope, key, value);
  };
  await expect(f.import()).rejects.toThrow("confirm token write failed");
  f.kv.set = baseSet;
  f.kv.delete = baseDelete;
});

it("registers image owners during snapshot restore so a concurrent import overwrite release cannot unlink the image", async () => {
  const f = await fixture();
  const { registerSnapshotFunction } = await import("../src/functions/snapshot.js");
  const snapshotDir = mkdtempSync(join(tmpdir(), "am-snapshot-restore-"));
  try {
    registerSnapshotFunction(f.sdk as never, f.kv as never, snapshotDir);

    // Create a snapshot containing an observation in a separate session referencing f.path,
    // so snapshot-restore can run concurrently while import holds mem:remember and obs:SESSION.
    const otherSessionId = "ses_restored_other";
    const now = new Date().toISOString();
    const restoredObs: CompressedObservation = {
      ...f.data.observations[SESSION][0],
      id: "obs_restored_img",
      sessionId: otherSessionId,
      timestamp: now,
      imageData: f.path,
    };
    await f.kv.set(KV.sessions, otherSessionId, {
      ...f.data.sessions[0],
      id: otherSessionId,
      startedAt: now,
    });
    await f.kv.set(KV.observations(otherSessionId), restoredObs.id, restoredObs);
    const snap = await f.sdk.trigger("mem::snapshot-create", { message: "with-image-obs" }) as {
      success: boolean;
      snapshot?: { commitHash: string };
    };
    expect(snap.success).toBe(true);
    const commitHash = snap.snapshot!.commitHash;
    // Remove the observation before the import starts so the import's imageScan does not see it,
    // then seed an observation in SESSION owning f.path.
    await f.kv.delete(KV.observations(otherSessionId), restoredObs.id);
    await f.import();

    // Seed a pending release for an unowned image so pre-import retry loads imageScan before
    // the observation overwrite triggers snapshot-restore.
    const { observationImageOwner, recordPendingRelease } = await import("../src/functions/image-refs.js");
    const extraImage = await f.replacement();
    await recordPendingRelease(f.kv as never, observationImageOwner(SESSION, "obs_preload_scan"), extraImage);

    const replacement = await f.replacement();
    const overwriteData = structuredClone(f.data);
    overwriteData.observations[SESSION][0].imageData = replacement;

    // Intercept the observation overwrite so snapshot-restore runs after the import's scan is loaded
    // and before the overwrite releases f.path.
    const baseSet = f.kv.set;
    const baseList = f.kv.list;
    let scanLoadedBeforeRestore = false;
    let restored = false;
    let restoreResult: unknown;
    f.kv.list = async (scope) => {
      if (!restored && scope === KV.memories) scanLoadedBeforeRestore = true;
      return baseList(scope);
    };
    f.kv.set = async (scope, key, value) => {
      const res = await baseSet(scope, key, value);
      if (!restored && scope === KV.observations(SESSION)) {
        restored = true;
        f.kv.set = baseSet;
        f.kv.list = baseList;
        restoreResult = await f.sdk.trigger("mem::snapshot-restore", { commitHash });
      }
      return res;
    };

    await f.import(overwriteData, "merge");
    expect(scanLoadedBeforeRestore).toBe(true);
    expect(restoreResult).toMatchObject({ success: true });
    expect(existsSync(f.path)).toBe(true);
    expect(await f.kv.list(KV.imageRefOwners(f.path))).toHaveLength(1);
    expect(await f.count()).toBeGreaterThanOrEqual(1);
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
});

it("continues quota cleanup to later unreferenced images when repairing count for a live image fails", async () => {
  const f = await fixture();
  const unreferenced = await f.replacement();
  // Seed a live legacy row with count 0 for f.path (oldest), plus unreferenced image (newer).
  await f.kv.set(KV.sessions, SESSION, f.data.sessions[0]);
  await f.kv.set(KV.observations(SESSION), f.data.observations[SESSION][0].id, f.data.observations[SESSION][0]);
  age(f.path, 120_000);
  age(unreferenced, 60_000);

  const baseSet = f.kv.set;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.imageRefs && key === f.path) throw new Error("repair write failed");
    return baseSet(scope, key, value);
  };
  const res = await f.cleanup();
  f.kv.set = baseSet;

  expect(res).toMatchObject({ evicted: 1 });
  expect(existsSync(f.path)).toBe(true);
  expect(existsSync(unreferenced)).toBe(false);
});

it("skips a stale retry attempt whose pending release was already completed so it cannot unlink an unowned file", async () => {
  const f = await fixture();
  const { observationImageOwner, recordPendingRelease, retryImageRefReleases } = await import("../src/functions/image-refs.js");
  const ownerId = observationImageOwner(SESSION, "obs_stale");
  await recordPendingRelease(f.kv as never, ownerId, f.path);

  const baseList = f.kv.list;
  let clearedAfterList = false;
  f.kv.list = async (scope) => {
    const out = await baseList(scope);
    if (!clearedAfterList && scope === KV.imageRefReleases) {
      clearedAfterList = true;
      for (const key of await f.kv.listKeys(KV.imageRefReleases)) {
        await f.kv.delete(KV.imageRefReleases, key);
      }
    }
    return out;
  };
  await retryImageRefReleases(f.kv as never, f.sdk as never);
  f.kv.list = baseList;

  expect(existsSync(f.path)).toBe(true);
});

it("does not drift legacy ref counts when pinning and reclaiming with mismatched legacy row cardinality", async () => {
  const f = await fixture();
  const { endImagePins, pinImageRef, retryImageRefReleases, unpinImageRef } = await import("../src/functions/image-refs.js");
  const row1 = f.data.observations[SESSION][0];
  const row2 = { ...row1, id: "obs_2" };
  await f.kv.set(KV.sessions, SESSION, f.data.sessions[0]);
  await f.kv.set(KV.observations(SESSION), row1.id, row1);
  await f.kv.set(KV.observations(SESSION), row2.id, row2);
  // Two legacy rows share an image whose count is 1.
  await f.kv.set(KV.imageRefs, f.path, 1);

  const pinA = "import_pin_legacy_1";
  await pinImageRef(f.kv as never, pinA, f.path);
  expect(await f.count()).toBe(1);
  await unpinImageRef(f.kv as never, f.sdk as never, pinA, f.path);
  endImagePins(pinA);
  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);

  // Same two legacy rows, abandoned pin reclaimed by age.
  const pinB = "import_pin_legacy_reclaim";
  await pinImageRef(f.kv as never, pinB, f.path);
  endImagePins(pinB);
  await retryImageRefReleases(f.kv as never, f.sdk as never, Date.now() + 20 * 60 * 1000);
  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("emits disk-size-delta when observe writes an image even if owner registration fails, without double counting on retry", async () => {
  const f = await fixture();
  rmSync(f.path, { force: true });
  const { registerObserveFunction } = await import("../src/functions/observe.js");
  registerObserveFunction(f.sdk as never, f.kv as never);

  const deltas: number[] = [];
  const origTrigger = f.sdk.trigger.bind(f.sdk);
  f.sdk.trigger = (async (idOrInput: unknown, payload?: unknown) => {
    if (typeof idOrInput === "object" && idOrInput && (idOrInput as { function_id?: string }).function_id === "mem::disk-size-delta") {
      deltas.push((idOrInput as { payload?: { deltaBytes?: number } }).payload?.deltaBytes ?? 0);
      return {};
    }
    return origTrigger(idOrInput as never, payload);
  }) as typeof f.sdk.trigger;

  const baseSet = f.kv.set;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.imageRefOwners(f.path)) throw new Error("owner write failed");
    return baseSet(scope, key, value);
  };
  const payload = {
    sessionId: "ses_delta", project: "image-import", cwd: "/work/image-import",
    hookType: "post_tool_use", timestamp: new Date().toISOString(),
    data: { tool_name: "Screenshot", tool_input: { index: 1 }, image_data: `data:image/png;base64,${PNG}` },
  };
  await expect(f.sdk.trigger("mem::observe", payload)).rejects.toThrow("owner write failed");
  f.kv.set = baseSet;

  expect(deltas).toHaveLength(1);
  expect(deltas[0]).toBeGreaterThan(0);

  await f.sdk.trigger("mem::observe", payload);
  expect(deltas).toHaveLength(1);
  expect(await f.count()).toBe(1);
});

it("avoids quadratic owner and legacy-row point reads when forgetting many observations sharing an image", async () => {
  const f = await fixture();
  const baseObs = f.data.observations[SESSION][0];
  const count = 40;
  await f.kv.set(KV.sessions, SESSION, f.data.sessions[0]);
  for (let i = 0; i < count; i++) {
    await f.kv.set(KV.observations(SESSION), `obs_legacy_${i}`, { ...baseObs, id: `obs_legacy_${i}` });
  }
  await f.kv.set(KV.imageRefs, f.path, count);

  let obsPointReads = 0;
  let ownerListCalls = 0;
  const baseGet = f.kv.get;
  const baseList = f.kv.list;
  f.kv.get = async (scope, key) => {
    if (scope === KV.observations(SESSION)) obsPointReads++;
    return baseGet(scope, key);
  };
  f.kv.list = async (scope) => {
    if (scope === KV.imageRefOwners(f.path)) ownerListCalls++;
    return baseList(scope);
  };

  const forget = await forgetter(f);
  await forget({ sessionId: SESSION });
  f.kv.get = baseGet;
  f.kv.list = baseList;

  expect(await f.count()).toBe(0);
  expect(existsSync(f.path)).toBe(false);
  expect(ownerListCalls).toBe(0);
  // Each forgetObservation reads its own row (or uses known) + ownerRowReferences once per release = O(N), not O(N^2).
  expect(obsPointReads).toBeLessThanOrEqual(count * 2);
});

it("pins incoming snapshot images so swapping images across rows never deletes a file claimed later", async () => {
  const f = await fixture();
  const { registerSnapshotFunction } = await import("../src/functions/snapshot.js");
  const snapshotDir = mkdtempSync(join(tmpdir(), "am-snapshot-swap-"));
  try {
    registerSnapshotFunction(f.sdk as never, f.kv as never, snapshotDir);
    const imgA = f.path;
    const imgB = await f.replacement();
    const now = new Date().toISOString();
    const memA: Memory = {
      id: "mem_swap_a",
      createdAt: now,
      updatedAt: now,
      type: "fact",
      title: "Memory A",
      content: "Initially owns A",
      concepts: [],
      files: [],
      sessionIds: [],
      strength: 7,
      version: 1,
      isLatest: true,
      imageRef: imgA,
    };
    const memB: Memory = { ...memA, id: "mem_swap_b", title: "Memory B", imageRef: imgB };
    const snapData = structuredClone(f.data);
    snapData.observations = {};
    snapData.sessions = [];
    snapData.memories = [memA, memB];
    await f.import(snapData, "merge");

    const snap = await f.sdk.trigger("mem::snapshot-create", { message: "before-swap" }) as {
      success: boolean;
      snapshot?: { commitHash: string };
    };
    expect(snap.success).toBe(true);

    const swapped = structuredClone(snapData);
    swapped.memories = [
      { ...memA, imageRef: imgB },
      { ...memB, imageRef: imgA },
    ];
    await f.import(swapped, "merge");

    const restored = await f.sdk.trigger("mem::snapshot-restore", { commitHash: snap.snapshot!.commitHash });
    expect(restored).toMatchObject({ success: true });
    expect(existsSync(imgA)).toBe(true);
    expect(existsSync(imgB)).toBe(true);
    expect(await f.count(imgA)).toBe(1);
    expect(await f.count(imgB)).toBe(1);
    expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
    expect(await f.kv.list(KV.imageRefPins(imgA))).toEqual([]);
    expect(await f.kv.list(KV.imageRefPins(imgB))).toEqual([]);
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
});

it("avoids quadratic imageRefReleases scans during replace imports with many distinct images", async () => {
  const f = await fixture();
  const images = await import("../src/utils/image-store.js");
  const total = 25;
  const baseObs = f.data.observations[SESSION][0];
  const bulk = structuredClone(f.data);
  bulk.observations[SESSION] = [];
  for (let i = 0; i < total; i++) {
    const saved = await images.saveImageToDisk(`data:image/png;base64,${PNG}${"\n".repeat(i + 1)}`);
    bulk.observations[SESSION].push({ ...baseObs, id: `obs_pin_${i}`, imageData: saved.filePath });
  }
  await f.import(bulk, "merge");

  let releaseReads = 0;
  const baseGet = f.kv.get;
  f.kv.get = async (scope, key) => {
    if (scope === KV.imageRefReleases) releaseReads++;
    return baseGet(scope, key);
  };
  await f.import(bulk, "replace");
  f.kv.get = baseGet;

  // One read per unpin is O(N); scanning all pins on each release would be >= N^2 (625).
  expect(releaseReads).toBeLessThan(total * 4);
});

it("preserves pinned unowned images during quota cleanup without repairing their ref count", async () => {
  const f = await fixture();
  const { endImagePins, pinImageRef } = await import("../src/functions/image-refs.js");
  const pinOwner = "import_pin_no_repair";
  await pinImageRef(f.kv as never, pinOwner, f.path);
  try {
    expect(await f.cleanup()).toMatchObject({ evicted: 0 });
    expect(existsSync(f.path)).toBe(true);
    expect(await f.count()).toBe(0);
    await f.import(f.data, "merge");
    expect(await f.count()).toBe(1);
  } finally {
    endImagePins(pinOwner);
  }
});

it("clears unused image embeddings on unpin even when ref count is already zero", async () => {
  const f = await fixture();
  const { endImagePins, pinImageRef, unpinImageRef } = await import("../src/functions/image-refs.js");
  const pinOwner = "import_pin_stale_emb";
  await f.kv.set(KV.imageEmbeddings, f.path, { imageRef: f.path, vector: [1, 0], modelName: "m", dimensions: 2, updatedAt: new Date().toISOString() });
  await pinImageRef(f.kv as never, pinOwner, f.path);
  expect(await f.count()).toBe(0);
  await unpinImageRef(f.kv as never, f.sdk as never, pinOwner, f.path);
  endImagePins(pinOwner);
  expect(await f.kv.get(KV.imageEmbeddings, f.path)).toBeNull();
});

it("runs onCommitted when a row write succeeds even if owner confirmation throws", async () => {
  const f = await fixture();
  const { observationImageOwner, writeOwnedImageRow } = await import("../src/functions/image-refs.js");
  const row = f.data.observations[SESSION][0];
  await f.import();

  const baseGet = f.kv.get;
  f.kv.get = async (scope, key) => {
    if (scope === KV.imageRefReleases) throw new Error("confirm read failed");
    return baseGet(scope, key);
  };
  let committed = 0;
  await expect(
    writeOwnedImageRow(f.kv as never, f.sdk as never, KV.observations(SESSION), row.id, observationImageOwner(SESSION, row.id), row, undefined, {
      onCommitted: () => { committed++; },
    }),
  ).rejects.toThrow("confirm read failed");
  f.kv.get = baseGet;
  expect(committed).toBe(1);

  const baseSet = f.kv.set;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.observations(SESSION)) throw new Error("row write failed");
    return baseSet(scope, key, value);
  };
  let failedCommit = 0;
  await expect(
    writeOwnedImageRow(f.kv as never, f.sdk as never, KV.observations(SESSION), row.id, observationImageOwner(SESSION, row.id), row, undefined, {
      onCommitted: () => { failedCommit++; },
    }),
  ).rejects.toThrow("row write failed");
  f.kv.set = baseSet;
  expect(failedCommit).toBe(0);
});

it("keeps outgoing image files on disk when a replace import fails before completing", async () => {
  const f = await fixture();
  await f.import();
  const replacement = await f.replacement();
  const nextData = structuredClone(f.data);
  nextData.observations[SESSION][0].imageData = replacement;

  const baseSet = f.kv.set;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.observations(SESSION)) throw new Error("replace write failed");
    return baseSet(scope, key, value);
  };
  await expect(f.import(nextData, "replace")).rejects.toThrow("replace write failed");
  f.kv.set = baseSet;

  expect(existsSync(f.path)).toBe(true);
  await f.import(f.data, "merge");
  expect(await f.count(f.path)).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it("persists a removeOwnerOnly rollback when acquireImageRef fails count write and owner delete without touching legacy counts", async () => {
  const f = await fixture();
  const { acquireImageRef, observationImageOwner, retryImageRefReleases } = await import("../src/functions/image-refs.js");
  await f.kv.set(KV.imageRefs, f.path, 1);

  const baseSet = f.kv.set;
  const baseDelete = f.kv.delete;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.imageRefs && key === f.path) throw new Error("count write failed");
    return baseSet(scope, key, value);
  };
  f.kv.delete = async (scope, key) => {
    if (scope === KV.imageRefOwners(f.path)) throw new Error("owner delete failed");
    return baseDelete(scope, key);
  };

  await expect(acquireImageRef(f.kv as never, observationImageOwner(SESSION, "obs_orphan"), f.path)).rejects.toThrow("count write failed");
  f.kv.set = baseSet;
  f.kv.delete = baseDelete;

  expect(await f.kv.list(KV.imageRefOwners(f.path))).toHaveLength(1);
  expect(await f.kv.list(KV.imageRefReleases)).toHaveLength(1);

  await retryImageRefReleases(f.kv as never, f.sdk as never);
  expect(await f.kv.list(KV.imageRefOwners(f.path))).toEqual([]);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
  expect(await f.count()).toBe(1);
});

it("serializes snapshot restore memory writes with forget on mem:remember", async () => {
  const f = await fixture();
  const { registerSnapshotFunction } = await import("../src/functions/snapshot.js");
  const snapshotDir = mkdtempSync(join(tmpdir(), "am-snapshot-lock-"));
  try {
    registerSnapshotFunction(f.sdk as never, f.kv as never, snapshotDir);
    const imgA = f.path;
    const imgB = await f.replacement();
    const now = new Date().toISOString();
    const memA: Memory = {
      id: "mem_race",
      createdAt: now,
      updatedAt: now,
      type: "fact",
      title: "Race memory",
      content: "Initial",
      concepts: [],
      files: [],
      sessionIds: [],
      strength: 7,
      version: 1,
      isLatest: true,
      imageRef: imgA,
    };
    const memB: Memory = { ...memA, imageRef: imgB };
    const snapData = structuredClone(f.data);
    snapData.observations = {};
    snapData.sessions = [];
    snapData.memories = [memB];
    await f.import(snapData, "merge");
    const snap = await f.sdk.trigger("mem::snapshot-create", { message: "mem-b" }) as {
      success: boolean;
      snapshot?: { commitHash: string };
    };
    expect(snap.success).toBe(true);
    await f.import({ ...snapData, memories: [memA] }, "replace");

    const forget = await forgetter(f);
    let enteredForget!: () => void;
    let resumeForget!: () => void;
    const forgetRead = new Promise<void>((r) => { enteredForget = r; });
    const allowDelete = new Promise<void>((r) => { resumeForget = r; });
    const baseGet = f.kv.get;
    let paused = false;
    f.kv.get = async (scope, key) => {
      const value = await baseGet(scope, key);
      if (!paused && scope === KV.memories && key === memA.id) {
        paused = true;
        enteredForget();
        await allowDelete;
      }
      return value;
    };

    const forgetting = forget({ memoryId: memA.id });
    await forgetRead;
    const restoring = f.sdk.trigger("mem::snapshot-restore", { commitHash: snap.snapshot!.commitHash });
    await new Promise((r) => setTimeout(r, 15));
    resumeForget();
    const [, restoreResult] = await Promise.all([forgetting, restoring]) as [unknown, { success: boolean }];
    f.kv.get = baseGet;

    expect(restoreResult.success).toBe(true);
    const current = await f.kv.get<Memory>(KV.memories, memA.id);
    expect(current?.imageRef).toBe(imgB);
    expect(await f.kv.list(KV.imageRefOwners(imgB))).toHaveLength(1);
    expect(await f.count(imgB)).toBe(1);
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
});

it("clears retired observation links from image embeddings when another owner keeps the file live", async () => {
  const f = await fixture();
  const obs1 = f.data.observations[SESSION][0];
  const obs2 = { ...obs1, id: "obs_2" };
  f.data.observations[SESSION] = [obs1, obs2];
  await f.import();
  await f.kv.set(KV.imageEmbeddings, f.path, {
    imageRef: f.path,
    vector: [1, 0],
    modelName: "m",
    dimensions: 2,
    updatedAt: new Date().toISOString(),
    sessionId: SESSION,
    observationId: obs1.id,
  });

  const forget = await forgetter(f);
  await forget({ sessionId: SESSION, observationIds: [obs1.id] });

  const emb = await f.kv.get<{ sessionId?: string; observationId?: string }>(KV.imageEmbeddings, f.path);
  expect(emb).not.toBeNull();
  expect(emb?.sessionId).toBeUndefined();
  expect(emb?.observationId).toBeUndefined();
  expect(await f.count()).toBe(1);
  expect(existsSync(f.path)).toBe(true);
});

it("continues keyword indexing later records when an earlier record fails embedding text formatting", async () => {
  const { indexRecordKeywords, getSearchIndex, setEmbeddingProvider, setVectorIndex } = await import("../src/functions/search.js");
  setVectorIndex({ add: vi.fn(), addBatch: vi.fn(), remove: vi.fn(), search: vi.fn(), save: vi.fn(), load: vi.fn(), size: () => 0 } as never);
  setEmbeddingProvider({ name: "mock", dimensions: 2, embed: vi.fn(), embedBatch: vi.fn() } as never);
  try {
    const now = new Date().toISOString();
    const badObs: CompressedObservation = {
      id: "obs_bad_concepts",
      sessionId: SESSION,
      timestamp: now,
      type: "discovery",
      title: "Bad observation",
      narrative: "Contains numeric concept",
      facts: [],
      files: [],
      concepts: [123 as unknown as string],
    };
    const goodObs = { ...badObs, id: "obs_good_concepts", title: "Good observation", narrative: "Valid concepts", concepts: ["ok"] };
    const badMem: Memory = {
      id: "mem_bad_concepts",
      createdAt: now,
      updatedAt: now,
      type: "fact",
      title: "Bad memory",
      content: "Contains numeric concept",
      concepts: [123 as unknown as string],
      files: [],
      sessionIds: [],
      strength: 7,
      version: 1,
      isLatest: true,
    };
    const goodMem: Memory = { ...badMem, id: "mem_good_concepts", title: "Good memory", content: "Valid memory", concepts: ["ok"] };

    const prepared = await indexRecordKeywords([badObs, goodObs], [badMem, goodMem]);
    expect(prepared.count).toBe(4);
    expect(getSearchIndex().has("obs_good_concepts")).toBe(true);
    expect(getSearchIndex().has("mem_good_concepts")).toBe(true);
    expect(prepared.vectorJobs.map((j) => j.id)).toEqual(["mem_good_concepts", "obs_good_concepts"]);
    for (const job of prepared.vectorJobs) job.revision?.release();
  } finally {
    setEmbeddingProvider(null);
    setVectorIndex(null);
  }
});

it("writes the global recovery record before the pin index entry and rolls back on pin failure", async () => {
  const f = await fixture();
  const { pinImageRef } = await import("../src/functions/image-refs.js");
  const writes: string[] = [];
  const baseSet = f.kv.set;
  f.kv.set = async (scope, key, value) => {
    if (scope === KV.imageRefReleases || scope === KV.imageRefPins(f.path)) writes.push(scope);
    if (scope === KV.imageRefPins(f.path)) throw new Error("pin write failed");
    return baseSet(scope, key, value);
  };
  await expect(pinImageRef(f.kv, "pin-owner", f.path)).rejects.toThrow("pin write failed");
  f.kv.set = baseSet;

  expect(writes).toEqual([KV.imageRefReleases, KV.imageRefPins(f.path)]);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
  expect(await f.kv.list(KV.imageRefPins(f.path))).toEqual([]);
});

it("preserves embedding links when replace restores the same observation and clears them when dropped", async () => {
  const f = await fixture();
  const obs1 = f.data.observations[SESSION][0];
  const obs2 = { ...obs1, id: "obs_2" };
  f.data.observations[SESSION] = [obs1, obs2];
  await f.import();
  const now = new Date().toISOString();
  await f.kv.set(KV.imageEmbeddings, f.path, {
    imageRef: f.path,
    vector: [1, 0],
    modelName: "m",
    dimensions: 2,
    updatedAt: now,
    sessionId: SESSION,
    observationId: obs1.id,
  });

  const keepRes = await f.import(f.data, "replace");
  expect(keepRes.success).toBe(true);
  const keptEmb = await f.kv.get<{ sessionId?: string; observationId?: string }>(KV.imageEmbeddings, f.path);
  expect(keptEmb?.sessionId).toBe(SESSION);
  expect(keptEmb?.observationId).toBe(obs1.id);

  const dropData = structuredClone(f.data);
  dropData.observations[SESSION] = [obs2];
  const dropRes = await f.import(dropData, "replace");
  expect(dropRes.success).toBe(true);
  const droppedEmb = await f.kv.get<{ sessionId?: string; observationId?: string }>(KV.imageEmbeddings, f.path);
  expect(droppedEmb).not.toBeNull();
  expect(droppedEmb?.sessionId).toBeUndefined();
  expect(droppedEmb?.observationId).toBeUndefined();
  expect(existsSync(f.path)).toBe(true);
});

it("persists deferred release policy when releaseImageRef fails during replace", async () => {
  const f = await fixture();
  const { observationImageOwner, releaseImageRef, retryImageRefReleases } = await import("../src/functions/image-refs.js");
  await f.import();
  await f.kv.set(KV.imageEmbeddings, f.path, {
    imageRef: f.path,
    vector: [1, 0],
    modelName: "m",
    dimensions: 2,
    updatedAt: new Date().toISOString(),
    sessionId: SESSION,
    observationId: f.data.observations[SESSION][0].id,
  });
  const obs = f.data.observations[SESSION][0];
  await f.kv.delete(KV.observations(SESSION), obs.id);

  const baseGet = f.kv.get;
  let failOnce = true;
  f.kv.get = async (scope, key) => {
    if (failOnce && scope === KV.imageRefs && key === f.path) {
      failOnce = false;
      throw new Error("transient read failure");
    }
    return baseGet(scope, key);
  };
  await releaseImageRef(f.kv, f.sdk, observationImageOwner(SESSION, obs.id), f.path, undefined, {
    unlinkUnused: false,
    preserveEmbeddings: true,
  });
  f.kv.get = baseGet;

  const pending = await f.kv.list<{ unlinkUnused?: boolean; preserveEmbeddings?: boolean }>(KV.imageRefReleases);
  expect(pending).toHaveLength(1);
  expect(pending[0].unlinkUnused).toBe(false);
  expect(pending[0].preserveEmbeddings).toBe(true);

  await retryImageRefReleases(f.kv, f.sdk);
  expect(existsSync(f.path)).toBe(true);
  expect(await f.kv.get(KV.imageEmbeddings, f.path)).not.toBeNull();
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("rolls back an owner write that commits and then rejects", async () => {
  const f = await fixture();
  const { acquireImageRef, observationImageOwner } = await import("../src/functions/image-refs.js");
  const baseSet = f.kv.set;
  f.kv.set = async (scope, key, value) => {
    await baseSet(scope, key, value);
    if (scope === KV.imageRefOwners(f.path)) throw new Error("lost write response");
  };
  await expect(acquireImageRef(f.kv, observationImageOwner(SESSION, "obs_lost"), f.path)).rejects.toThrow("lost write response");
  f.kv.set = baseSet;

  expect(await f.kv.list(KV.imageRefOwners(f.path))).toEqual([]);
  expect(await f.count()).toBe(0);
});

it("clears a retired owner embedding link on retry when another owner keeps the count alive", async () => {
  const f = await fixture();
  const { observationImageOwner, releaseImageRef, retryImageRefReleases } = await import("../src/functions/image-refs.js");
  const obs1 = f.data.observations[SESSION][0];
  const obs2 = { ...obs1, id: "obs_2" };
  f.data.observations[SESSION] = [obs1, obs2];
  await f.import();
  await f.kv.set(KV.imageEmbeddings, f.path, {
    imageRef: f.path,
    vector: [1, 0],
    modelName: "m",
    dimensions: 2,
    updatedAt: new Date().toISOString(),
    sessionId: SESSION,
    observationId: obs1.id,
  });
  await f.kv.delete(KV.observations(SESSION), obs1.id);

  const baseGet = f.kv.get;
  let failOnce = true;
  f.kv.get = async (scope, key) => {
    if (failOnce && scope === KV.imageEmbeddings && key === f.path) {
      failOnce = false;
      throw new Error("embedding read failure");
    }
    return baseGet(scope, key);
  };
  await releaseImageRef(f.kv, f.sdk, observationImageOwner(SESSION, obs1.id), f.path);
  f.kv.get = baseGet;

  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefReleases)).toHaveLength(1);

  await retryImageRefReleases(f.kv, f.sdk);
  const emb = await f.kv.get<{ sessionId?: string; observationId?: string }>(KV.imageEmbeddings, f.path);
  expect(emb).not.toBeNull();
  expect(emb?.sessionId).toBeUndefined();
  expect(emb?.observationId).toBeUndefined();
  expect(await f.count()).toBe(1);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});

it("serializes embedding publication with owner link cleanup", async () => {
  const f = await fixture();
  const { registerVisionSearchFunctions } = await import("../src/functions/vision-search.js");
  const { observationImageOwner, releaseImageRef } = await import("../src/functions/image-refs.js");
  const obs1 = f.data.observations[SESSION][0];
  const obs2 = { ...obs1, id: "obs_2" };
  f.data.observations[SESSION] = [obs1, obs2];
  await f.import();
  await f.kv.set(KV.imageEmbeddings, f.path, {
    imageRef: f.path,
    vector: [1, 0],
    modelName: "m",
    dimensions: 2,
    updatedAt: new Date().toISOString(),
    sessionId: SESSION,
    observationId: obs1.id,
  });

  registerVisionSearchFunctions(f.sdk, f.kv, {
    name: "mock-image",
    dimensions: 2,
    embed: async () => new Float32Array([0, 1]),
    embedImage: async () => new Float32Array([0, 1]),
  });
  await f.kv.delete(KV.observations(SESSION), obs1.id);

  let enteredClear!: () => void;
  let resumeClear!: () => void;
  const clearPaused = new Promise<void>((r) => { enteredClear = r; });
  const allowClear = new Promise<void>((r) => { resumeClear = r; });
  const baseGet = f.kv.get;
  let paused = false;
  f.kv.get = async (scope, key) => {
    const val = await baseGet(scope, key);
    if (!paused && scope === KV.imageEmbeddings && key === f.path) {
      paused = true;
      enteredClear();
      await allowClear;
    }
    return val;
  };

  const releasing = releaseImageRef(f.kv, f.sdk, observationImageOwner(SESSION, obs1.id), f.path);
  await clearPaused;
  const embedding = f.sdk.trigger("mem::vision-embed", {
    imageRef: f.path,
    sessionId: SESSION,
    observationId: obs2.id,
  });
  await new Promise((r) => setTimeout(r, 15));
  resumeClear();
  await Promise.all([releasing, embedding]);
  f.kv.get = baseGet;

  const emb = await f.kv.get<{ sessionId?: string; observationId?: string }>(KV.imageEmbeddings, f.path);
  expect(emb?.sessionId).toBe(SESSION);
  expect(emb?.observationId).toBe(obs2.id);
});

it("clears deferred policy after replace so retry removes retired images and embeddings while keeping restored ones", async () => {
  const f = await fixture();
  const { retryImageRefReleases } = await import("../src/functions/image-refs.js");
  const keptPath = await f.replacement();
  age(keptPath);
  const initial = structuredClone(f.data);
  const retiredObs = initial.observations[SESSION][0];
  const keptObs = { ...retiredObs, id: "obs_kept", imageData: keptPath };
  initial.observations[SESSION] = [retiredObs, keptObs];
  await f.import(initial, "merge");

  const now = new Date().toISOString();
  await f.kv.set(KV.imageEmbeddings, f.path, {
    imageRef: f.path,
    vector: [1, 0],
    modelName: "m",
    dimensions: 2,
    updatedAt: now,
    sessionId: SESSION,
    observationId: retiredObs.id,
  });
  await f.kv.set(KV.imageEmbeddings, keptPath, {
    imageRef: keptPath,
    vector: [0, 1],
    modelName: "m",
    dimensions: 2,
    updatedAt: now,
    sessionId: SESSION,
    observationId: keptObs.id,
  });

  const nextData = structuredClone(f.data);
  nextData.observations[SESSION] = [{ ...keptObs, id: "obs_kept_restored" }];

  const baseGet = f.kv.get;
  const failedPaths = new Set<string>();
  f.kv.get = async (scope, key) => {
    if (scope === KV.imageRefs && (key === f.path || key === keptPath) && !failedPaths.has(key)) {
      failedPaths.add(key);
      throw new Error("transient release read failure");
    }
    return baseGet(scope, key);
  };
  const res = await f.import(nextData, "replace");
  f.kv.get = baseGet;

  expect(res.success).toBe(true);
  expect(failedPaths).toEqual(new Set([f.path, keptPath]));
  const pending = await f.kv.list<{ imageRef: string; unlinkUnused?: boolean; preserveEmbeddings?: boolean }>(KV.imageRefReleases);
  expect(pending).toHaveLength(2);
  for (const entry of pending) {
    expect(entry.unlinkUnused).toBeUndefined();
    expect(entry.preserveEmbeddings).toBeUndefined();
  }

  await retryImageRefReleases(f.kv, f.sdk);
  expect(existsSync(f.path)).toBe(false);
  expect(await f.kv.get(KV.imageEmbeddings, f.path)).toBeNull();
  expect(await f.count(f.path)).toBe(0);
  expect(await f.kv.list(KV.imageRefOwners(f.path))).toEqual([]);

  expect(existsSync(keptPath)).toBe(true);
  const keptEmb = await f.kv.get<{ sessionId?: string; observationId?: string }>(KV.imageEmbeddings, keptPath);
  expect(keptEmb).not.toBeNull();
  expect(keptEmb?.observationId).toBeUndefined();
  expect(await f.count(keptPath)).toBe(1);
  expect(await f.kv.list(KV.imageRefReleases)).toEqual([]);
});
