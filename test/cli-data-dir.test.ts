import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { managedRuntimeDirs, resolveDataDir } from "../src/cli-data-dir.js";

describe("resolveDataDir", () => {
  it("prefers --data-dir over AGENTMEMORY_DATA_DIR", () => {
    const cwd = "/repo/project";
    const home = "/home/alex";
    const resolved = resolveDataDir({
      args: ["--data-dir", "~/flag-state"],
      env: { AGENTMEMORY_DATA_DIR: "~/env-state" },
      cwd,
      home,
      platform: "linux",
    });

    expect(resolved).toEqual({
      dataDir: resolve(cwd, join(home, "flag-state")),
      source: "flag",
    });
  });

  it("uses AGENTMEMORY_DATA_DIR when --data-dir is absent", () => {
    const cwd = "/repo/project";
    const home = "/home/alex";
    const resolved = resolveDataDir({
      args: [],
      env: { AGENTMEMORY_DATA_DIR: "~/env-state" },
      cwd,
      home,
      platform: "linux",
    });

    expect(resolved).toEqual({
      dataDir: resolve(cwd, join(home, "env-state")),
      source: "env",
    });
  });

  it("defaults to a platform data directory outside cwd", () => {
    const cwd = "/repo/project";
    const home = "/home/alex";
    const resolved = resolveDataDir({
      args: [],
      env: {},
      cwd,
      home,
      platform: "linux",
    });

    expect(resolved).toEqual({
      dataDir: join(home, ".local", "share", "agentmemory"),
      source: "default",
    });
    expect(resolved.dataDir.startsWith(cwd)).toBe(false);
  });

  it("uses the macOS Application Support default", () => {
    const home = "/Users/alex";
    const resolved = resolveDataDir({
      args: [],
      env: {},
      cwd: "/repo/project",
      home,
      platform: "darwin",
    });

    expect(resolved).toEqual({
      dataDir: join(home, "Library", "Application Support", "agentmemory"),
      source: "default",
    });
  });

  it("accepts both instance flag forms", () => {
    const options = {
      env: {},
      cwd: "/repo/project",
      home: "/home/alex",
      platform: "linux" as const,
    };
    expect(resolveDataDir({ ...options, args: ["--instance", "2"] })).toEqual(
      resolveDataDir({ ...options, args: ["--instance=2"] }),
    );
    expect(resolveDataDir({ ...options, args: ["--instance=2"] }).dataDir).toBe(
      join("/home/alex", ".local", "share", "agentmemory", "instance-2"),
    );
  });

  it("adopts legacy data without sharing it with another instance", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentmemory-data-"));
    mkdirSync(join(cwd, ".git"));
    mkdirSync(join(cwd, "data"));
    writeFileSync(join(cwd, "data", "iii-config.yaml"), ""); // Legacy marker recognized during data-dir migration.
    const home = join(cwd, "home");
    const base = { cwd, home, platform: "linux" as const };
    const defaultDir = join(home, ".local", "share", "agentmemory");
    try {
      expect(resolveDataDir({ args: [], env: {}, ...base })).toEqual({
        dataDir: join(cwd, "data"),
        source: "legacy",
      });
      expect(
        resolveDataDir({
          args: ["--instance", "1"],
          env: { XDG_DATA_HOME: join(cwd, "xdg") },
          ...base,
        }),
      ).toEqual({
        dataDir: join(defaultDir, "instance-1"),
        source: "default",
        relocatedFrom: join(cwd, "xdg", "agentmemory"),
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps a populated platform store ahead of a legacy cwd store", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentmemory-cwd-"));
    const home = mkdtempSync(join(tmpdir(), "agentmemory-home-"));
    mkdirSync(join(cwd, "data", "state_store.db"), { recursive: true });
    writeFileSync(join(cwd, "data", "state_store.db", "mem%3Amemories.bin"), "old");
    const defaultDir = join(home, ".local", "share", "agentmemory");
    mkdirSync(join(defaultDir, "state_store.db"), { recursive: true });
    writeFileSync(join(defaultDir, "state_store.db", "mem%3Amemories.bin"), "real");
    try {
      expect(resolveDataDir({ args: [], env: {}, cwd, home, platform: "linux" })).toEqual({
        dataDir: defaultDir,
        source: "default",
        ignoredLegacy: join(cwd, "data"),
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the legacy cwd store when the platform store holds no sessions or memories", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentmemory-cwd-"));
    const home = mkdtempSync(join(tmpdir(), "agentmemory-home-"));
    mkdirSync(join(cwd, "data", "state_store.db"), { recursive: true });
    writeFileSync(join(cwd, "data", "state_store.db", "mem%3Amemories.bin"), "legacy");
    const defaultDir = join(home, ".local", "share", "agentmemory");
    mkdirSync(join(defaultDir, "state_store.db"), { recursive: true });
    writeFileSync(join(defaultDir, "iii-config.yaml"), "");
    writeFileSync(join(defaultDir, "state_store.db", "mem%3Aconfig.bin"), "x");
    writeFileSync(join(defaultDir, "state_store.db", "mem%3Asessions.bin"), "");
    try {
      expect(resolveDataDir({ args: [], env: {}, cwd, home, platform: "linux" })).toEqual({
        dataDir: join(cwd, "data"),
        source: "legacy",
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not adopt an unrelated data directory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentmemory-data-"));
    mkdirSync(join(cwd, ".git"));
    mkdirSync(join(cwd, "data"));
    const home = "/home/alex";
    try {
      expect(
        resolveDataDir({
          args: [],
          env: {},
          cwd,
          home,
          platform: "linux",
        }),
      ).toEqual({
        dataDir: join(home, ".local", "share", "agentmemory"),
        source: "default",
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps an XDG data directory outside the current git worktree", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentmemory-data-"));
    mkdirSync(join(cwd, ".git"));
    const xdgDataHome = mkdtempSync(join(tmpdir(), "agentmemory-xdg-"));
    try {
      expect(
        resolveDataDir({
          args: [],
          env: { XDG_DATA_HOME: xdgDataHome },
          cwd,
          home: "/home/alex",
          platform: "linux",
        }),
      ).toEqual({
        dataDir: join(xdgDataHome, "agentmemory"),
        source: "default",
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(xdgDataHome, { recursive: true, force: true });
    }
  });
});

describe("managedRuntimeDirs", () => {
  it("lists the default runtime dir and every instance dir regardless of the selected --instance", () => {
    const home = "/home/alex";
    const options = { env: {}, cwd: "/repo/project", home, platform: "linux" as const };
    const fromDefault = managedRuntimeDirs({ ...options, args: ["upgrade"] });
    const fromInstance = managedRuntimeDirs({ ...options, args: ["upgrade", "--instance", "3"] });
    const fromInline = managedRuntimeDirs({ ...options, args: ["upgrade", "--instance=7"] });

    expect(fromDefault).toHaveLength(51);
    expect(fromDefault[0]).toBe(join(home, ".agentmemory"));
    expect(fromDefault).toContain(join(home, ".local", "share", "agentmemory", "instance-1"));
    expect(fromDefault).toContain(join(home, ".local", "share", "agentmemory", "instance-50"));
    expect(fromInstance).toEqual(fromDefault);
    expect(fromInline).toEqual(fromDefault);
  });

  it("keeps a --data-dir override for the instance dirs", () => {
    const home = resolve("/home/alex");
    const dirs = managedRuntimeDirs({
      args: ["doctor", "--data-dir", "~/state", "--instance", "2"],
      env: {},
      cwd: "/repo/project",
      home,
      platform: "linux",
    });
    expect(dirs).toContain(join(home, "state", "instance-1"));
    expect(dirs).toContain(join(home, "state", "instance-2"));
  });
});
