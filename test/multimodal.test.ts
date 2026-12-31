import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { IIIClient } from "iii-sdk";

vi.mock("iii-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("iii-sdk")>();
  return {
    ...actual,
    getContext: () => ({
      logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    }),
  };
});

vi.mock("../src/functions/search.js", () => ({
  getVectorIndex: () => null,
  getSearchIndex: () => ({
    add: vi.fn(),
  }),
  vectorIndexAddGuarded: vi.fn().mockResolvedValue(false),
  scheduleIndexSave: vi.fn(),
}));

const mockTrigger = vi.fn().mockResolvedValue(undefined);
const mockSdk = { trigger: mockTrigger } as any;

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      if (!store.has(scope)) return [];
      return Array.from(store.get(scope)!.values()) as T[];
    },
    getStore: () => store,
  };
}

const kv = mockKV() as any;

import { registerObserveFunction } from "../src/functions/observe.js";
import { registerCompressFunction } from "../src/functions/compress.js";
import { FINALIZE_DUE_KEY } from "../src/functions/session-finalize.js";
import { KV } from "../src/state/schema.js";
import { IMAGES_DIR } from "../src/utils/image-store.js";
import type { RawObservation, CompressedObservation, MemoryProvider } from "../src/types.js";

const VALID_COMPRESS_XML = `<observation><type>image</type>
<title>Screenshot of Red Dot</title>
<subtitle>Test image observation</subtitle>
<facts><fact>Image shows a single red pixel on white background</fact></facts>
<narrative>A vision model described a screenshot showing a red dot on a white background</narrative>
<concepts><concept>testing</concept><concept>screenshot</concept></concepts>
<files></files>
<importance>5</importance></observation>`;

describe("End-to-End Multimodal Flow", () => {
  let savedImagePath: string | undefined;

  afterAll(() => {
    if (savedImagePath && existsSync(savedImagePath)) {
      rmSync(savedImagePath);
      console.log(`Cleanup: Removed test image at ${savedImagePath}`);
    }
  });

  beforeEach(() => {
    mockTrigger.mockClear();
    vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "true");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("Step 1: Agent image should be successfully saved to hard drive", async () => {
    let observeCallback: any = null;
    const sdkMocker = { ...mockSdk, registerFunction: vi.fn((id, cb) => { if (id === "mem::observe") observeCallback = cb; }) };
    registerObserveFunction(sdkMocker, kv);

    const fakeIncomingData = {
      hookType: "post_tool_use",
      sessionId: "test-session",
      timestamp: new Date().toISOString(),
      data: {
        tool_name: "screenshot",
        tool_output: {
          image_data: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z/C/HgAGgwJ/lK3Q6wAAAABJRU5ErkJggg=="
        }
      }
    };

    const res = await observeCallback(fakeIncomingData);
    expect(res.observationId).toBeDefined();

    const obsList = await kv.list("mem:obs:test-session");
    expect(obsList.length).toBe(1);

    const raw = obsList[0] as RawObservation;
    expect(raw.modality).toBe("mixed");

    expect(raw.imageData).toBeDefined();
    expect(typeof raw.imageData).toBe("string");
    expect(existsSync(raw.imageData!)).toBe(true);

    savedImagePath = raw.imageData;

    const deltaCalls = mockTrigger.mock.calls.filter(
      (c: any[]) => c[0]?.function_id === "mem::disk-size-delta"
    );
    expect(deltaCalls.length).toBe(1);
    expect(deltaCalls[0][0].payload.deltaBytes).toBeGreaterThan(0);
  });

  it("embeds a screenshot only after its observation is stored", async () => {
    vi.stubEnv("AGENTMEMORY_IMAGE_EMBEDDINGS", "true");
    const store = mockKV();
    let observe: any = null;
    const embedded: unknown[] = [];
    const trigger = vi.fn(async ({ function_id, payload }: any) => {
      if (function_id !== "mem::vision-embed") return;
      const row = store.getStore().get(`mem:obs:${payload.sessionId}`)?.get(payload.observationId) as RawObservation | undefined;
      embedded.push(row?.imageData === payload.imageRef);
    });
    registerObserveFunction({ trigger, registerFunction: (id: string, cb: unknown) => { if (id === "mem::observe") observe = cb; } } as any, store as any);
    await observe({
      hookType: "post_tool_use", sessionId: "embed-session", timestamp: new Date().toISOString(),
      data: { tool_name: "screenshot", tool_output: { image_data: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z/C/HgAGgwJ/lK3Q6wAAAABJRU5ErkJggg==" } },
    });
    expect(embedded).toEqual([true]);
  });

  it("does not retain an image when scheduling finalization for a late capture fails", async () => {
    vi.stubEnv("AGENTMEMORY_FINALIZE_IDLE_MS", "120000");
    const store = mockKV();
    const sessionId = "late-screenshot";
    const timestamp = new Date().toISOString();
    await store.set(KV.sessions, sessionId, {
      id: sessionId, project: "/repo", cwd: "/repo", status: "completed", startedAt: timestamp, endedAt: timestamp,
    });
    const get = store.get;
    const readError = new Error("finalization queue unavailable");
    vi.spyOn(store, "get").mockImplementation(async (scope, key) => {
      if (scope === KV.config && key === FINALIZE_DUE_KEY) throw readError;
      return get(scope, key);
    });
    const registerFunction = vi.fn<IIIClient["registerFunction"]>();
    registerObserveFunction({ trigger: mockTrigger, registerFunction } as never, store as never);
    const observe = registerFunction.mock.calls.find(([id]) => id === "mem::observe")?.[1];
    if (typeof observe !== "function") throw new Error("mem::observe was not registered");
    const image = Buffer.from(randomUUID()).toString("base64");
    const imagePath = join(IMAGES_DIR, `${createHash("sha256").update(image).digest("hex")}.png`);
    try {
      await expect(observe({
        hookType: "post_tool_use", sessionId, timestamp, project: "/repo", cwd: "/repo",
        data: { tool_name: "screenshot", tool_output: { image_data: `data:image/png;base64,${image}` } },
      })).rejects.toBe(readError);
      expect.soft(await store.get(KV.imageRefs, imagePath)).toBeNull();
      expect(existsSync(imagePath)).toBe(false);
    } finally {
      rmSync(imagePath, { force: true });
    }
  });

  it("Step 2 & 3: mem::compress should call the vision model and store compressed observation in KV", async () => {
    const mockProvider: MemoryProvider = {
      name: "mock-vision",
      compress: async (_systemPrompt, userPrompt) => {
        expect(userPrompt).toContain("TEST_VISION_RESULT: I see a red dot");
        return VALID_COMPRESS_XML;
      },
      summarize: async () => "",
      describeImage: async (_base64, _mimeType, _prompt) => {
        return "TEST_VISION_RESULT: I see a red dot";
      },
    };

    let compressCallback: any = null;
    const sdkMocker = {
      ...mockSdk,
      registerFunction: vi.fn((id, cb) => {
        if (id === "mem::compress") compressCallback = cb;
      }),
    };
    registerCompressFunction(sdkMocker, kv, mockProvider);

    expect(compressCallback).not.toBeNull();

    const rawObsList = await kv.list("mem:obs:test-session");
    const raw = rawObsList[0] as RawObservation;

    expect(raw.modality).toBeDefined();
    expect(raw.imageData).toBe(savedImagePath);

    const result = await compressCallback({
      observationId: raw.id,
      sessionId: raw.sessionId,
    });

    expect(result.success).toBe(true);
    expect(result.compressed).toBeDefined();

    const compressed = result.compressed as CompressedObservation;
    expect(compressed.imageDescription).toBe("TEST_VISION_RESULT: I see a red dot");
    expect(compressed.imageRef).toBe(savedImagePath);
    expect(compressed.modality).toBe("mixed");
    expect(compressed.title).toBe("Screenshot of Red Dot");
    expect(compressed.narrative).toContain("red dot");

    const stored = await kv.get("mem:obs:test-session", raw.id!) as CompressedObservation | null;
    expect(stored).not.toBeNull();
    expect(stored!.imageDescription).toBe("TEST_VISION_RESULT: I see a red dot");
    expect(stored!.imageRef).toBe(savedImagePath);
  });
});

describe("Disk Size Manager", () => {
  it("should increment disk size and trigger cleanup when over quota", async () => {
    const localKv = mockKV() as any;
    const localTrigger = vi.fn().mockResolvedValue(undefined);
    const localSdk = { trigger: localTrigger } as any;

    let managerCallback: any = null;
    const sdkMocker = {
      ...localSdk,
      registerFunction: vi.fn((id: string, cb: any) => {
        if (id === "mem::disk-size-delta") managerCallback = cb;
      }),
    };

    const { registerDiskSizeManager } = await import("../src/functions/disk-size-manager.js");
    registerDiskSizeManager(sdkMocker, localKv);

    expect(managerCallback).not.toBeNull();

    const res1 = await managerCallback({ deltaBytes: 1000 });
    expect(res1.success).toBe(true);
    expect(res1.currentTotal).toBe(1000);

    const res2 = await managerCallback({ deltaBytes: 2000 });
    expect(res2.success).toBe(true);
    expect(res2.currentTotal).toBe(3000);

    expect(localTrigger).not.toHaveBeenCalled();
  });

  it("should trigger cleanup when total exceeds max bytes", async () => {
    const originalEnv = process.env.AGENTMEMORY_IMAGE_STORE_MAX_BYTES;
    try {
      process.env.AGENTMEMORY_IMAGE_STORE_MAX_BYTES = "5000";

      const localKv = mockKV() as any;
      const localTrigger = vi.fn().mockResolvedValue(undefined);
      const localSdk = { trigger: localTrigger } as any;

      let managerCallback: any = null;
      const sdkMocker = {
        ...localSdk,
        registerFunction: vi.fn((id: string, cb: any) => {
          if (id === "mem::disk-size-delta") managerCallback = cb;
        }),
      };

      const { registerDiskSizeManager } = await import("../src/functions/disk-size-manager.js");
      registerDiskSizeManager(sdkMocker, localKv);

      await managerCallback({ deltaBytes: 3000 });
      expect(localTrigger).not.toHaveBeenCalled();

      await managerCallback({ deltaBytes: 3000 });
      expect(localTrigger).toHaveBeenCalledWith(
        expect.objectContaining({
          function_id: "mem::image-quota-cleanup",
          payload: {},
        }),
      );
    } finally {
      if (originalEnv === undefined) {
        delete process.env.AGENTMEMORY_IMAGE_STORE_MAX_BYTES;
      } else {
        process.env.AGENTMEMORY_IMAGE_STORE_MAX_BYTES = originalEnv;
      }
    }
  });

  it("should clamp negative totals to zero", async () => {
    const localKv = mockKV() as any;
    const localSdk = { trigger: vi.fn().mockResolvedValue(undefined) } as any;

    let managerCallback: any = null;
    const sdkMocker = {
      ...localSdk,
      registerFunction: vi.fn((id: string, cb: any) => {
        if (id === "mem::disk-size-delta") managerCallback = cb;
      }),
    };

    const { registerDiskSizeManager } = await import("../src/functions/disk-size-manager.js");
    registerDiskSizeManager(sdkMocker, localKv);

    const res = await managerCallback({ deltaBytes: -99999 });
    expect(res.currentTotal).toBe(0);
  });

  it("should reject invalid deltaBytes", async () => {
    const localKv = mockKV() as any;
    const localSdk = { trigger: vi.fn().mockResolvedValue(undefined) } as any;

    let managerCallback: any = null;
    const sdkMocker = {
      ...localSdk,
      registerFunction: vi.fn((id: string, cb: any) => {
        if (id === "mem::disk-size-delta") managerCallback = cb;
      }),
    };

    const { registerDiskSizeManager } = await import("../src/functions/disk-size-manager.js");
    registerDiskSizeManager(sdkMocker, localKv);

    const res = await managerCallback({ deltaBytes: "not-a-number" });
    expect(res.success).toBe(false);
  });
});

describe("Image Refs", () => {
  it("should increment and decrement ref counts correctly with deletion parity", async () => {
    const localKv = mockKV() as any;
    const localTrigger = vi.fn().mockResolvedValue(undefined);
    const localSdk = { trigger: localTrigger } as any;

    const { saveImageToDisk } = await import("../src/utils/image-store.js");
    const { incrementImageRef, decrementImageRef, getImageRefCount } = await import("../src/functions/image-refs.js");

    const result = await saveImageToDisk(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z/C/HgAGgwJ/lK3Q6wAAAABJRU5ErkJggg=="
    );
    const testFile = result.filePath;
    
    expect(existsSync(testFile)).toBe(true);

    // Initial state
    expect(await getImageRefCount(localKv, testFile)).toBe(0);

    // Increment to 1
    await incrementImageRef(localKv, testFile);
    expect(await getImageRefCount(localKv, testFile)).toBe(1);

    // Increment to 2 (shared image)
    await incrementImageRef(localKv, testFile);
    expect(await getImageRefCount(localKv, testFile)).toBe(2);

    // Decrement from 2 to 1
    await decrementImageRef(localKv, localSdk, testFile);
    expect(await getImageRefCount(localKv, testFile)).toBe(1);
    
    // (c) shared image with refcount >= 2 is NOT deleted when one decrements
    expect(existsSync(testFile)).toBe(true);
    expect(localTrigger).not.toHaveBeenCalled();

    // (a) decrementing to zero triggers image file deletion and negative delta
    await decrementImageRef(localKv, localSdk, testFile);
    expect(await getImageRefCount(localKv, testFile)).toBe(0);
    expect(existsSync(testFile)).toBe(false);

    const deltaCalls = localTrigger.mock.calls.filter(
      (c: any[]) => c[0]?.function_id === "mem::disk-size-delta"
    );
    expect(deltaCalls.length).toBe(1);
    expect(deltaCalls[0][0].payload.deltaBytes).toBeLessThan(0);

    // (b) decrementing an already-zero/unknown ref is a no-op
    localTrigger.mockClear();
    await decrementImageRef(localKv, localSdk, "/fake/unknown/path.png");
    expect(await getImageRefCount(localKv, "/fake/unknown/path.png")).toBe(0);
    const noOpDeltaCalls = localTrigger.mock.calls.filter(
      (c: any[]) => c[0]?.function_id === "mem::disk-size-delta"
    );
    expect(noOpDeltaCalls.length).toBe(0);
  });
});

describe("Image Store", () => {
  let testFilePath: string | undefined;

  afterAll(() => {
    if (testFilePath && existsSync(testFilePath)) {
      rmSync(testFilePath);
    }
  });

  it("saveImageToDisk should return filePath and bytesWritten", async () => {
    const { saveImageToDisk } = await import("../src/utils/image-store.js");
    const result = await saveImageToDisk(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z/C/HgAGgwJ/lK3Q6wAAAABJRU5ErkJggg=="
    );

    expect(result.filePath).toBeDefined();
    expect(typeof result.filePath).toBe("string");
    expect(result.filePath.length).toBeGreaterThan(0);
    expect(result.bytesWritten).toBeGreaterThan(0);
    expect(existsSync(result.filePath)).toBe(true);

    testFilePath = result.filePath;
  });

  it("deleteImage should return deletedBytes after successful deletion", async () => {
    const { deleteImage } = await import("../src/utils/image-store.js");

    expect(testFilePath).toBeDefined();
    expect(existsSync(testFilePath!)).toBe(true);

    const result = await deleteImage(testFilePath!);
    expect(result.deletedBytes).toBeGreaterThan(0);
    expect(existsSync(testFilePath!)).toBe(false);

    testFilePath = undefined;
  });

  it("deleteImage should return 0 for non-existent files", async () => {
    const { deleteImage } = await import("../src/utils/image-store.js");
    const result = await deleteImage("/non/existent/file.png");
    expect(result.deletedBytes).toBe(0);
  });

  it("saveImageToDisk should return empty for empty input", async () => {
    const { saveImageToDisk } = await import("../src/utils/image-store.js");
    const result = await saveImageToDisk("");
    expect(result.filePath).toBe("");
    expect(result.bytesWritten).toBe(0);
  });
});

describe("mem::compress image descriptions", () => {
  const leakyUrl = `postgres://${["deploy", "hunter2pass"].join(":")}@db.internal:5432/app`;

  async function compressImage(provider: MemoryProvider): Promise<CompressedObservation> {
    let handler: any = null;
    const sdk = { ...mockSdk, registerFunction: vi.fn((id, cb) => { if (id === "mem::compress") handler = cb; }) };
    const store = mockKV() as any;
    registerCompressFunction(sdk, store, provider);
    const raw = {
      id: "obs_img_scrub",
      sessionId: "ses_img_scrub",
      timestamp: new Date().toISOString(),
      hookType: "post_tool_use",
      toolName: "screenshot",
      modality: "image",
      imageData: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    } as unknown as RawObservation;
    await store.set(`mem:obs:${raw.sessionId}`, raw.id, raw);
    const result = await handler({ observationId: raw.id, sessionId: raw.sessionId, raw });
    expect(result.success).toBe(true);
    return (await store.get("mem:obs:ses_img_scrub", "obs_img_scrub")) as CompressedObservation;
  }

  it("scrubs credentials from the vision description before storing it", async () => {
    const stored = await compressImage({
      name: "mock-vision",
      compress: async () => VALID_COMPRESS_XML,
      summarize: async () => "",
      describeImage: async () => `terminal shows ${leakyUrl}`,
    });
    expect(stored.imageDescription).toBe("terminal shows postgres://[REDACTED_SECRET]@db.internal:5432/app");
    expect(JSON.stringify(stored)).not.toContain("hunter2pass");
  });

  it("omits imageDescription when no description was produced", async () => {
    const stored = await compressImage({
      name: "mock-text",
      compress: async () => VALID_COMPRESS_XML,
      summarize: async () => "",
    });
    expect(stored).not.toHaveProperty("imageDescription");
  });
});
