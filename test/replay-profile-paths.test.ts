import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerReplayFunctions } from "../src/functions/replay.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

let home: string;
let profile: string;
let target: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "replay-paths-"));
  profile = join(home, "custom");
  target = join(home, "other");
  mkdirSync(join(target, "app"), { recursive: true });
  writeFileSync(join(target, "app", "entry.jsonl"), "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", profile);
  vi.stubEnv("AGENTMEMORY_IMPORT_ROOT", undefined);
  vi.stubEnv("AGENTMEMORY_DATA_DIR", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function link(directory: string, path: string) {
  symlinkSync(directory, path, process.platform === "win32" ? "junction" : "dir");
}

function replay(path?: string) {
  const sdk = mockSdk();
  registerReplayFunctions(sdk as never, mockKV() as never);
  return sdk.trigger("mem::replay::import-jsonl", { path });
}

it.each(["custom", ".claude"])("does not grant access through a linked %s projects root", async name => {
  const parent = join(home, name);
  const projects = join(parent, "projects");
  mkdirSync(parent);
  link(target, projects);
  expect(await replay(projects)).toMatchObject({ success: false, error: "symlinks are not supported" });
  for (const root of [projects, target]) {
    expect(await replay(join(root, "app"))).toMatchObject({ success: false });
    expect(await replay(join(root, "app", "entry.jsonl"))).toMatchObject({ success: false });
  }

  vi.stubEnv("AGENTMEMORY_IMPORT_ROOT", target);
  expect(await replay(join(target, "app"))).toMatchObject({ success: true, discovered: 1 });
});

it("permits a linked profile parent but still confines nested links", async () => {
  const parent = join(home, "physical");
  const projects = join(parent, "projects");
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, "local.jsonl"), "");
  link(parent, profile);
  link(target, join(projects, "outside"));

  expect(await replay()).toMatchObject({ success: true, discovered: 1 });
  expect(await replay(join(profile, "projects", "outside", "app"))).toMatchObject({ success: false });
});
