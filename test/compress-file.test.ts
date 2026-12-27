import { link, rename } from "node:fs/promises";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const fileStore = new Map<string, string>();
const symlinkPaths = new Set<string>();
const openEloopPaths = new Set<string>();
const failWritePaths = new Set<string>();
const closeFile = vi.fn<(path: string) => void>();
const matches = (set: Set<string>, path: string) =>
  [...set].some((p) => path === p || path.startsWith(p.replace(/[^/\\]+$/, (name) => `.${name}.`)));

const { constants: fsConstants } = await vi.importActual<typeof import("node:fs")>("node:fs");

vi.mock("node:fs/promises", () => ({
  realpath: vi.fn(async (path: string) => path),
  lstat: vi.fn(async (path: string) => {
    if (symlinkPaths.has(path)) {
      return { isSymbolicLink: () => true, isFile: () => false };
    }
    if (!fileStore.has(path)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${path}'`), {
        code: "ENOENT",
      });
    }
    return { isSymbolicLink: () => false, isFile: () => true, mode: 0o644 };
  }),
  open: vi.fn(async (path: string, flags?: number) => {
    if (typeof flags === "number" && (flags & fsConstants.O_TRUNC) && fileStore.has(path)) fileStore.set(path, "");
    if (matches(openEloopPaths, path)) {
      throw Object.assign(new Error("ELOOP: too many levels of symbolic links"), {
        code: "ELOOP",
      });
    }
    if (typeof flags === "number" && (flags & fsConstants.O_CREAT) && (flags & fsConstants.O_EXCL)) {
      if (fileStore.has(path) || symlinkPaths.has(path)) {
        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      }
      fileStore.set(path, "");
    }
    return {
      writeFile: vi.fn(async (content: string) => {
        if (matches(failWritePaths, path)) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        fileStore.set(path, content);
      }),
      close: vi.fn(async () => { closeFile(path); }),
    };
  }),
  rename: vi.fn(async (from: string, to: string) => {
    const value = fileStore.get(from);
    if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    fileStore.set(to, value);
    fileStore.delete(from);
  }),
  link: vi.fn(async (from: string, to: string) => {
    if (fileStore.has(to) || symlinkPaths.has(to)) {
      throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    }
    const value = fileStore.get(from);
    if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    fileStore.set(to, value);
  }),
  rm: vi.fn(async (path: string) => {
    fileStore.delete(path);
  }),
  readFile: vi.fn(async (path: string) => {
    const value = fileStore.get(path);
    if (value === undefined) throw new Error("ENOENT");
    return Buffer.from(value);
  }),
  writeFile: vi.fn(async (path: string, content: string) => {
    fileStore.set(path, content);
  }),
}));

import { registerCompressFileFunction } from "../src/functions/compress-file.js";
import { NoopProvider } from "../src/providers/noop.js";
import { ResilientProvider } from "../src/providers/resilient.js";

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
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (
      idOrInput: string | { function_id: string; payload: unknown },
      data?: unknown,
    ) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

describe("mem::compress-file", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;
  let summarize: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env.AGENTMEMORY_IMPORT_ROOT = "/tmp";
    fileStore.clear();
    symlinkPaths.clear();
    openEloopPaths.clear();
    failWritePaths.clear();
    closeFile.mockReset();
    sdk = mockSdk();
    kv = mockKV();
    summarize = vi.fn();
    registerCompressFileFunction(
      sdk as never,
      kv as never,
      { name: "test-provider", summarize, compress: summarize } as never,
    );
  });

  it("rejects symlinks", async () => {
    symlinkPaths.add(resolve("/tmp/notes.md"));
    const result = (await sdk.trigger("mem::compress-file", {
      filePath: resolve("/tmp/notes.md"),
    })) as { success: boolean; error: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain("symlink");
    expect(summarize).not.toHaveBeenCalled();
    expect(fileStore.size).toBe(0);
  });

  it("rejects TOCTOU symlink swap at write time via O_NOFOLLOW", async () => {
    const path = resolve("/tmp/notes.md");
    fileStore.set(
      path,
      "# Title\n\nVisit https://example.com\n\n```ts\nconst x = 1;\n```\n\nContent.",
    );
    summarize.mockResolvedValue(
      "# Title\n\nVisit https://example.com\n\n```ts\nconst x = 1;\n```\n\nShort.",
    );
    openEloopPaths.add(path);

    const result = (await sdk.trigger("mem::compress-file", {
      filePath: path,
    })) as { success: boolean; error: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain("symlink");
  });

  it.each([
    ["edit", "My later edit"],
    ["removal", undefined],
    ["symlink swap", "Original text"],
  ])("respects a source %s during summarization", async (change, expected) => {
    const path = resolve("/tmp/notes.md");
    fileStore.set(path, "Original text");
    summarize.mockImplementation(async () => {
      if (change === "edit") fileStore.set(path, "My later edit");
      if (change === "removal") fileStore.delete(path);
      if (change === "symlink swap") symlinkPaths.add(path);
      return "Short";
    });

    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/changed/) });
    expect(fileStore.get(path)).toBe(expected);
    expect(fileStore.has(resolve("/tmp/notes.original.md"))).toBe(false);
  });

  it("preserves edits made while staging output and keeps the published backup", async () => {
    const path = resolve("/tmp/notes.md");
    const backupPath = resolve("/tmp/notes.original.md");
    fileStore.set(path, "Original text");
    summarize.mockResolvedValue("Short");
    closeFile.mockImplementation(() => {
      if (fileStore.has(backupPath)) fileStore.set(path, "My later edit");
    });

    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/changed/), backupPath });
    expect([...fileStore.entries()]).toEqual([[path, "My later edit"], [backupPath, "Original text"]]);
  });

  it("keeps the original file when writing the compressed version fails", async () => {
    const path = resolve("/tmp/notes.md");
    const backupPath = resolve("/tmp/notes.original.md");
    const original = "# Title\n\nVisit https://example.com\n\n```ts\nconst x = 1;\n```\n\nContent.";
    fileStore.set(path, original);
    summarize.mockResolvedValue("# Title\n\nVisit https://example.com\n\n```ts\nconst x = 1;\n```\n\nShort.");
    failWritePaths.add(path);

    const result = (await sdk.trigger("mem::compress-file", {
      filePath: path,
    })) as { success: boolean; error?: string };
    expect(result.success).toBe(false);
    expect(result.error ?? "").not.toContain("not found");
    expect(summarize).toHaveBeenCalled();
    expect(fileStore.get(path)).toBe(original);
    expect([...fileStore.keys()].filter((k) => k.endsWith(".tmp"))).toEqual([]);
    expect(fileStore.get(backupPath)).toBe(original);
    expect(result).toMatchObject({ backupPath });

    failWritePaths.delete(path);
    await expect(sdk.trigger("mem::compress-file", { filePath: path })).resolves.toMatchObject({
      success: false,
      error: "backup file already exists",
    });

    const savedBackupPath = resolve("/tmp/notes.saved.md");
    await rename(backupPath, savedBackupPath);
    const retry = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(retry).toMatchObject({ success: true, backupPath });
    expect(fileStore.get(savedBackupPath)).toBe(original);
    expect(fileStore.get(backupPath)).toBe(original);
    expect(fileStore.get(path)).toContain("Short.");
  });

  it("keeps a replacement backup when an overlapping compression succeeds", async () => {
    const path = resolve("/tmp/notes.md");
    const backupPath = resolve("/tmp/notes.original.md");
    const secondBackupPath = resolve("/tmp/notes.original.backup.md");
    const original = "# Title\n\nSome long explanation.";
    const secondCompression = "# Title\n\nShorter.";
    fileStore.set(path, original);
    summarize.mockResolvedValueOnce("# Title\n\nShort explanation.").mockResolvedValueOnce(secondCompression);
    let secondResult: unknown;
    vi.mocked(rename).mockImplementationOnce(async () => {
      secondResult = await sdk.trigger("mem::compress-file", { filePath: backupPath });
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });

    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(secondResult).toMatchObject({ success: true, backupPath: secondBackupPath });
    expect(result).toMatchObject({ success: false, error: "failed to write compressed file" });
    expect(fileStore.get(path)).toBe(original);
    expect(fileStore.get(backupPath)).toBe(secondCompression);
    expect(fileStore.get(secondBackupPath)).toBe(original);
  });

  it("rejects non-markdown paths", async () => {
    const result = (await sdk.trigger("mem::compress-file", {
      filePath: "/tmp/readme.txt",
    })) as { success: boolean; error: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain(".md");
  });

  it("does not publish a backup when writing it fails", async () => {
    const path = resolve("/tmp/notes.md");
    const backupPath = resolve("/tmp/notes.original.md");
    const original = "# Title\n\nSome long explanation.";
    fileStore.set(path, original);
    summarize.mockResolvedValue("# Title\n\nShorter.");
    failWritePaths.add(backupPath);

    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(result).toMatchObject({ success: false, error: "failed to write backup file" });
    expect([...fileStore.entries()]).toEqual([[path, original]]);
  });

  it("does not publish the backup until after closing the completed file", async () => {
    const path = resolve("/tmp/notes.md");
    const backupPath = resolve("/tmp/notes.original.md");
    const original = "# Title\n\nSome long explanation.";
    fileStore.set(path, original);
    summarize.mockResolvedValue("# Title\n\nShorter.");
    const publishedOnClose: boolean[] = [];
    closeFile.mockImplementation(() => { publishedOnClose.push(fileStore.has(backupPath)); });

    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(result).toMatchObject({ success: true, backupPath });
    expect(publishedOnClose).toEqual([false, true]);
    expect(fileStore.get(backupPath)).toBe(original);
  });

  it("does not change either file when atomic backup publication is unsupported", async () => {
    const path = resolve("/tmp/notes.md");
    const original = "# Title\n\nSome long explanation.";
    fileStore.set(path, original);
    summarize.mockResolvedValue("# Title\n\nShorter.");
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }));

    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(result).toMatchObject({ success: false, error: "failed to write backup file" });
    expect([...fileStore.entries()]).toEqual([[path, original]]);
  });

  it("returns file not found for missing paths", async () => {
    const result = (await sdk.trigger("mem::compress-file", {
      filePath: "/tmp/nonexistent.md",
    })) as { success: boolean; error: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain("not found");
  });

  it("refuses the wrapped no-op provider without changing the file", async () => {
    const path = resolve("/tmp/notes.md");
    const original = "Some longer prose without any Markdown structure.";
    fileStore.set(path, original);
    const provider = new ResilientProvider(new NoopProvider());
    const summarizeNoop = vi.spyOn(provider, "summarize");
    registerCompressFileFunction(sdk as never, kv as never, provider);

    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(fileStore.get(path)).toBe(original);
    expect(fileStore.has(resolve("/tmp/notes.original.md"))).toBe(false);
    expect(result).toMatchObject({ success: false, error: "no_provider" });
    expect(summarizeNoop).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", " \n\t"],
    ["empty fenced Markdown", "```markdown\n\n```"],
  ])("rejects %s output without changing the file", async (_label, output) => {
    const path = resolve("/tmp/notes.md");
    const original = "Some longer prose without any Markdown structure.";
    fileStore.set(path, original);
    summarize.mockResolvedValue(output);

    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(fileStore.get(path)).toBe(original);
    expect(fileStore.has(resolve("/tmp/notes.original.md"))).toBe(false);
    expect(result).toMatchObject({ success: false, error: "compression validation failed" });
  });

  it("compresses markdown and writes .original.md backup", async () => {
    const path = resolve("/tmp/notes.md");
    fileStore.set(
      path,
      "# Title\n\nVisit https://example.com\n\n```ts\nconst x = 1;\n```\n\nSome long explanation.",
    );

    summarize.mockResolvedValue(
      "# Title\n\nVisit https://example.com\n\n```ts\nconst x = 1;\n```\n\nShort explanation.",
    );

    const result = (await sdk.trigger("mem::compress-file", {
      filePath: path,
    })) as {
      success: boolean;
      backupPath: string;
      compressedChars: number;
      originalChars: number;
    };

    expect(result.success).toBe(true);
    expect(result.backupPath).toBe(resolve("/tmp/notes.original.md"));
    expect(fileStore.get(resolve("/tmp/notes.original.md"))).toContain("Some long explanation.");
    expect(fileStore.get(path)).toContain("Short explanation.");
    expect(result.compressedChars).toBeLessThan(result.originalChars);
  });

  it("refuses a second compression without overwriting the original backup", async () => {
    const path = resolve("/tmp/notes.md");
    const backupPath = resolve("/tmp/notes.original.md");
    const original = "# Title\n\nSome long explanation.";
    const firstCompression = "# Title\n\nShort explanation.";
    fileStore.set(path, original);
    summarize
      .mockResolvedValueOnce(firstCompression)
      .mockResolvedValueOnce("# Title\n\nShorter.");

    await expect(sdk.trigger("mem::compress-file", { filePath: path })).resolves.toMatchObject({
      success: true,
      backupPath,
    });
    const result = await sdk.trigger("mem::compress-file", { filePath: path });

    expect(fileStore.get(backupPath)).toBe(original);
    expect(fileStore.get(path)).toBe(firstCompression);
    expect(result).toMatchObject({ success: false, error: "backup file already exists" });
    expect(summarize).toHaveBeenCalledTimes(1);
    expect([...fileStore.keys()].sort()).toEqual([path, backupPath].sort());
  });

  it("allows only one compression to succeed when writes compete for a backup", async () => {
    const path = resolve("/tmp/notes.md");
    const backupPath = resolve("/tmp/notes.original.md");
    const original = "# Title\n\nSome long explanation.";
    const compressed = "# Title\n\nShorter.";
    fileStore.set(path, original);
    summarize.mockResolvedValue(compressed);

    const compress = () => sdk.trigger("mem::compress-file", { filePath: path });
    const results = await Promise.all([compress(), compress()]);

    expect(summarize).toHaveBeenCalledTimes(2);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ success: true, backupPath }),
      { success: false, error: "backup file already exists" },
    ]));
    expect(fileStore.get(backupPath)).toBe(original);
    expect(fileStore.get(path)).toBe(compressed);
    expect([...fileStore.keys()].sort()).toEqual([path, backupPath].sort());
  });

  it("fails validation when URLs change", async () => {
    const path = resolve("/tmp/guide.md");
    fileStore.set(path, "# Guide\n\nhttps://example.com\n");
    summarize.mockResolvedValue("# Guide\n\nhttps://different.example.com\n");

    const result = (await sdk.trigger("mem::compress-file", {
      filePath: path,
    })) as { success: boolean; error: string; details: string[] };

    expect(result.success).toBe(false);
    expect(result.error).toContain("validation");
    expect(result.details.some((d) => d.includes("url"))).toBe(true);
    expect(fileStore.get(resolve("/tmp/guide.original.md"))).toBeUndefined();
  });

  it("uses a distinct backup path for *.original.md inputs", async () => {
    const path = resolve("/tmp/notes.original.md");
    fileStore.set(path, "# Title\n\nLong original body.");
    summarize.mockResolvedValue("# Title\n\nShort body.");

    const result = (await sdk.trigger("mem::compress-file", {
      filePath: path,
    })) as { success: boolean; backupPath: string };

    expect(result.success).toBe(true);
    expect(result.backupPath).toBe(resolve("/tmp/notes.original.backup.md"));
    expect(fileStore.get(resolve("/tmp/notes.original.backup.md"))).toBe(
      "# Title\n\nLong original body.",
    );
    expect(fileStore.get(path)).toBe("# Title\n\nShort body.");
  });
});
