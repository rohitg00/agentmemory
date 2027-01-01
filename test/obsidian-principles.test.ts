import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerObsidianExportFunction } from "../src/functions/obsidian-export.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

let root: string;
const project = "../../app";
const options = { project, principles: true };
const lesson = { id: "../a", project, content: "Check deployment", context: "private", sourceIds: ["private"] };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "am-principles-"));
  vi.stubEnv("AGENTMEMORY_EXPORT_ROOT", root);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function setup() {
  const sdk = mockSdk();
  const kv = mockKV();
  registerObsidianExportFunction(sdk as never, kv as never);
  const run = (payload: unknown = options) =>
    sdk.trigger("mem::obsidian-export", payload) as Promise<{ indexPath: string; vaultDir: string }>;
  return { kv, run };
}

it("pages only lessons and links live notes for exactly one project", async () => {
  const { kv, run } = setup();
  Object.assign(kv, {
    async *iterate(scope: string, opts: { pageSize: number }) {
      expect(scope).toBe(KV.lessons);
      expect(opts.pageSize).toBeLessThanOrEqual(100);
      yield [lesson, { ...lesson, id: "removed", deleted: true }, { ...lesson, id: "global", project: undefined }];
      yield [{ ...lesson, id: ".._a", content: "Ignore ]] ![[other]]" }, { ...lesson, id: "other", project: "../app" }];
    },
  });
  const result = await run();
  expect(result).toMatchObject({ success: true, exported: { principles: 2 }, preserved: 0 });
  expect(await readdir(result.vaultDir)).toEqual(["principles"]);
  const index = await readFile(result.indexPath, "utf8");
  expect(index).not.toContain("[[other]]");
  const targets = [...index.matchAll(/\[\[(principles\/project_\w+\/lesson_\w+)\|/g)];
  expect(targets).toHaveLength(2);
  for (const [, target] of targets) {
    const note = await readFile(join(result.vaultDir, `${target}.md`), "utf8");
    expect(note).toContain('status: "unverified"');
    expect(note).toContain("Counterexample");
    expect(note).not.toContain("private");
    expect(note).not.toContain("[[other]]");
  }
});

it("preserves edited notes and indexes and links new lessons on the next export", async () => {
  const { kv, run } = setup();
  await kv.set(KV.lessons, lesson.id, lesson);
  const first = await run();
  const dir = dirname(first.indexPath);
  const note = join(dir, (await readdir(dir)).find(name => name.startsWith("lesson_"))!);
  expect(await readFile(note, "utf8")).toContain('id: "../a"');
  await writeFile(note, "Checked");
  await writeFile(first.indexPath, "My index");
  expect(await run()).toMatchObject({ indexPath: first.indexPath, exported: { principles: 0 }, preserved: 1 });
  expect(await readdir(dir)).toHaveLength(2);
  await kv.set(KV.lessons, "new", { ...lesson, id: "new", content: "New lesson" });
  const next = await run();
  expect(await readFile(next.indexPath, "utf8")).toContain(basename(note, ".md"));
  expect(await readFile(next.indexPath, "utf8")).toContain("New lesson");
  expect(await readFile(first.indexPath, "utf8")).toBe("My index");
  expect(await readFile(note, "utf8")).toBe("Checked");
});

it("fails closed for invalid scopes, mixed types, and linked directories and notes", async () => {
  const { kv, run } = setup();
  await kv.set(KV.lessons, lesson.id, lesson);
  for (const args of [{ project }, { principles: true }, { ...options, project: " " },
    { ...options, types: ["sessions"] }, { principles: "true" }, { ...options, vaultDir: tmpdir() }]) {
    expect(await run(args)).toMatchObject({ success: false });
  }
  expect(await readdir(root)).toEqual([]);
  const vault = join(root, "vault");
  const alias = join(vault, "principles");
  await mkdir(vault);
  await symlink(root, alias, "dir");
  expect(await run()).toMatchObject({ success: false });
  await rm(alias);
  const dir = dirname((await run()).indexPath);
  const note = join(dir, (await readdir(dir)).find(name => name.startsWith("lesson_"))!);
  await rm(note);
  const target = join(root, "file.md");
  await writeFile(target, "Unrelated");
  await symlink(target, note);
  expect(await run()).toMatchObject({ success: false });
  expect(await readFile(target, "utf8")).toBe("Unrelated");
});
