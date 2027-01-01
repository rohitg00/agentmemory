import { describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { buildSyntheticCompression } from "../src/functions/compress-synthetic.js";
import { budgetImportedObservationSources } from "../src/functions/observation-source-budget.js";
import { parseJsonlText } from "../src/replay/jsonl-parser.js";
import { registerFileIndexFunction } from "../src/functions/file-index.js";
import type { CompressedObservation } from "../src/types.js";
import { DedupMap } from "../src/functions/dedup.js";
import { rawFromObservationSource, withoutObservationSource } from "../src/functions/observation-source.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const FILE = "/home/me/app/src/auth.ts";

function patch(...lines: string[]): string {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
}

function filesOf(toolName: string, toolInput: unknown): string[] {
  return buildSyntheticCompression({
    id: "obs_1",
    sessionId: "ses_1",
    timestamp: "2026-12-25T10:00:00.000Z",
    hookType: "post_tool_use",
    toolName,
    toolInput,
    raw: {},
  }).files;
}

describe("file history of a captured tool call", () => {
  const edit = patch("*** Update File: src/auth.ts", "@@", "-old", "+new");

  it.each([
    ["a Codex patch", "post_tool_use", "apply_patch", { command: edit }],
    ["an OpenCode patch", "post_tool_use", "patch", JSON.stringify({ patchText: edit })],
    ["an OpenCode edit", "post_tool_use", "edit", JSON.stringify({ filePath: FILE, oldString: "old", newString: "new" })],
    ["a Pi edit", "post_tool_use", "edit", JSON.stringify({ path: FILE, edits: [{ oldText: "old", newText: "new" }] })],
    ["an Oh My Pi read of some lines", "post_tool_use", "read", JSON.stringify({ path: "src/auth.ts:50-200" })],
    ["a failed edit", "post_tool_failure", "Edit", JSON.stringify({ file_path: FILE, old_string: "old", new_string: "new" })],
  ])("finds the file of %s", async (_name, hookType, tool_name, tool_input) => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);
    registerFileIndexFunction(sdk as never, kv as never);

    await sdk.trigger("mem::observe", {
      hookType,
      sessionId: "ses_1",
      project: "app",
      cwd: "/home/me/app",
      timestamp: "2026-12-25T10:00:00.000Z",
      data: { tool_name, tool_input, tool_output: "done" },
    });
    const history = (await sdk.trigger("mem::file-context", { files: ["src/auth.ts"] })) as {
      files: Array<{ observations: Array<{ sessionId: string }> }>;
    };

    expect(history.files.flatMap((entry) => entry.observations.map((obs) => obs.sessionId))).toEqual(["ses_1"]);
  });
});

describe("file history across checkouts", () => {
  function fixture() {
    const sdk = mockSdk();
    const kv = mockKV();
    const dedup = new DedupMap();
    registerObserveFunction(sdk as never, kv as never, dedup);
    registerFileIndexFunction(sdk as never, kv as never);
    const observe = (sessionId: string, cwd: string, file = "src/auth.ts") =>
      sdk.trigger("mem::observe", {
        hookType: "post_tool_use", sessionId, project: "app", cwd,
        timestamp: "2026-12-25T10:00:00.000Z",
        data: { tool_name: "apply_patch", tool_input: { command: patch("*** Update File: " + file) } },
      });
    const history = async (file: string) => {
      const result = await sdk.trigger("mem::file-context", { files: [file] }) as {
        files: Array<{ observations: Array<{ sessionId: string; obsId: string }> }>;
      };
      return result.files.flatMap((entry) => entry.observations);
    };
    const sessions = async (file: string) => (await history(file)).map((obs) => obs.sessionId).sort();
    return { kv, observe, history, sessions, dedup };
  }

  it("matches absolute names in one checkout and allows relative history across checkouts", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    await f.observe("a", "/work/a/app");
    await f.observe("b", "/work/b/app", "./src/auth.ts");
    await f.observe("c", "/work/c/app/nested", "../src/auth.ts");
    expect(await f.sessions("/work/a/app/src/auth.ts")).toEqual(["a"]);
    expect(await f.sessions("/work/b/app/src/auth.ts")).toEqual(["b"]);
    expect(await f.sessions("/work/c/app/src/../src/auth.ts")).toEqual(["c"]);
    expect(await f.sessions("/archive/work/a/app/src/auth.ts")).toEqual([]);
    expect(await f.sessions("./src/auth.ts")).toEqual(["a", "b", "c"]);
  });

  it("keeps identical edits in different folders of the same session", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    for (const cwd of ["/work/a/app", "/work/b/app", "/work/b/app"]) await f.observe("a", cwd);
    expect(await f.history("src/auth.ts")).toHaveLength(2);
    const a = await f.history("/work/a/app/src/auth.ts");
    const b = await f.history("/work/b/app/src/auth.ts");
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0].obsId).not.toBe(b[0].obsId);
  });

  it("compares Windows drive paths and UNC shares independently of the daemon OS", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    await f.observe("a", "C:\\work\\app", "src\\auth.ts");
    await f.observe("b", "D:/work/app");
    await f.observe("c", "\\\\host\\share\\app");
    expect(await f.sessions("c:/work/app/src/auth.ts")).toEqual(["a"]);
    expect(await f.sessions("D:\\work\\app\\src\\auth.ts")).toEqual(["b"]);
    expect(await f.sessions("\\\\host\\share\\app\\src\\auth.ts")).toEqual(["c"]);
    expect(await f.sessions("src/auth.ts")).toEqual(["a", "b", "c"]);
  });

  it("scopes file URLs to their checkout and keeps POSIX names case sensitive", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    await f.observe("a", "/work/a app");
    await f.observe("b", "/work/b app", "file:///work/b%20app/src/auth.ts");
    expect(await f.sessions("file:///work/a%20app/src/auth.ts")).toEqual(["a"]);
    expect(await f.sessions("file:///work/b%20app/src/auth.ts")).toEqual(["b"]);
    expect(await f.sessions("/work/b app/src/auth.ts")).toEqual(["b"]);
    expect(await f.sessions("/work/B app/src/auth.ts")).toEqual([]);
    expect(await f.sessions("file:///work/%2F/src/auth.ts")).toEqual([]);
  });

  it("keeps private directories out of the summary and never truncates a checkout into another one", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    await f.observe("a", "/work/<private>hidden</private>/app");
    const [obs] = await f.kv.list<CompressedObservation>("mem:obs:a");
    expect(JSON.stringify(obs)).not.toContain("hidden");
    expect(JSON.stringify(withoutObservationSource(obs))).not.toContain("/work/");
    expect(obs.fileCwd).toBeNull();
    const oversized = "/work/" + "x".repeat(4096);
    const input = { ...obs, fileCwd: oversized, source: { ...obs.source!, fileCwd: "/work/a" } };
    const plan = budgetImportedObservationSources([input]);
    if (!plan.success) throw new Error(plan.error);
    const [row] = plan.observations;
    expect(row.fileCwd).toBeNull();
    expect(row.source?.fileCwd).toBeUndefined();
    expect(row.source?.toolName).toBe("apply_patch");
    await f.kv.set("mem:sessions", "a", { id: "a", cwd: "/work/a", startedAt: obs.timestamp });
    await f.kv.set("mem:obs:a", row.id, row);
    expect(await f.sessions("/work/a/src/auth.ts")).toEqual([]);
    expect(await f.sessions("src/auth.ts")).toEqual(["a"]);
  });

  it("uses a stable legacy directory when the tool output alone was truncated", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    for (const [id, firstCwd] of [["stable", "/work/a"], ["moved", "/work/b"]]) {
      await f.kv.set("mem:sessions", id, { id, cwd: "/work/a", firstCwd, startedAt: "2026-12-25" });
      await f.kv.set("mem:obs:" + id, "obs", {
        title: "edit", id: "obs", files: ["src/auth.ts"], importance: 5,
        source: { hookType: "post_tool_use", originalBytes: 24000, truncated: true, toolName: "Edit" },
      });
    }
    expect(await f.sessions("/work/a/src/auth.ts")).toEqual(["stable"]);
  });

  it("keeps the tool directory when a compressor discovers files later", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    const initial = buildSyntheticCompression({
      id: "late", sessionId: "s", timestamp: "2026-12-25", hookType: "post_tool_use",
      toolName: "Bash", toolInput: { command: "cat src/auth.ts" }, raw: {},
    }, "/work/b");
    expect(initial.files).toEqual([]);
    await f.kv.set("mem:sessions", "s", { id: "s", cwd: "/work/a", startedAt: initial.timestamp });
    await f.kv.set("mem:obs:s", initial.id, { ...initial, files: ["src/auth.ts"] });
    expect(await f.sessions("/work/a/src/auth.ts")).toEqual([]);
    expect(await f.sessions("/work/b/src/auth.ts")).toEqual(["s"]);
    expect(JSON.stringify(withoutObservationSource(initial))).not.toContain("/work/");
  });

  it("survives an exhausted session source budget without disclosing or reassigning the directory", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    await f.observe("s", "/work/b");
    const [obs] = await f.kv.list<CompressedObservation>("mem:obs:s");
    const large = buildSyntheticCompression({
      id: "big", sessionId: "s", timestamp: obs.timestamp, hookType: "post_tool_use", toolName: "Write",
      toolInput: { file_path: "other.ts" }, toolOutput: "x".repeat(20000), raw: {},
    });
    const existing = Array.from({ length: 512 }, (_, i) => ({ ...large, id: "seed_" + i }));
    const plan = budgetImportedObservationSources([obs], existing);
    if (!plan.success) throw new Error(plan.error);
    const saved = plan.observations[0];
    expect(saved.source).toBeUndefined();
    expect(plan.sourceOmitted).toBe(1);
    expect(JSON.stringify(withoutObservationSource(saved))).not.toContain("/work/");
    await f.kv.set("mem:sessions", "s", { id: "s", cwd: "/work/a", startedAt: obs.timestamp });
    await f.kv.set("mem:obs:s", saved.id, saved);
    expect(await f.sessions("/work/a/src/auth.ts")).toEqual([]);
    expect(await f.sessions("/work/b/src/auth.ts")).toEqual(["s"]);
    expect(await f.sessions("src/auth.ts")).toEqual(["s"]);
  });

  it("uses each transcript entry's checkout for relative files", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    const lines = ["/work/a", "/work/b"].map((cwd, i) => JSON.stringify({
      type: "assistant", sessionId: "transcript", cwd, timestamp: "2026-12-25",
      message: { role: "assistant", content: [{ type: "tool_use", id: "call_" + i,
        name: "Edit", input: { file_path: "src/auth.ts" } }] },
    }));
    const parsed = parseJsonlText(lines.join("\n"));
    await f.kv.set("mem:sessions", parsed.sessionId, { id: parsed.sessionId, cwd: parsed.cwd, startedAt: "2026-12-25" });
    const rows = parsed.observations.map(raw => buildSyntheticCompression(raw));
    expect(rows).toHaveLength(2);
    for (const row of rows) await f.kv.set("mem:obs:transcript", row.id, row);
    for (const [i, dir] of ["a", "b"].entries()) {
      expect((await f.history("/work/" + dir + "/src/auth.ts")).map(hit => hit.obsId)).toEqual([rows[i].id]);
    }
    expect(await f.history("src/auth.ts")).toHaveLength(2);
  });

  it("never guesses the checkout for an unlabelled tool in a mixed or unidentified transcript", () => {
    const tool = JSON.stringify({
      type: "assistant", message: { role: "assistant", content: [
        { type: "tool_use", id: "x", name: "Edit", input: { file_path: "src/auth.ts" } },
      ] },
    });
    const result = JSON.stringify({
      type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "x", content: "ok" },
      ] },
    });
    const parse = (directories: string[]) => {
      const lines = directories.map(cwd => JSON.stringify({ type: "system", cwd }));
      return parseJsonlText([tool, ...lines, result].join("\n")).observations
        .map(raw => buildSyntheticCompression(raw).fileCwd);
    };
    expect(parse([])).toEqual([null, null]);
    expect(parse(["/a", "/a"])).toEqual(["/a", "/a"]);
    expect(parse(["/a", "/b"])).toEqual([null, null]);
  });

  it("rejects a private checkout before replay can turn it into another file path", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    const lines = ["/work/<private>hidden</private>/app", "/work/public", undefined].map((cwd, i) => JSON.stringify({
      type: "assistant", sessionId: "mixed", cwd, timestamp: "2026-12-25",
      message: { role: "assistant", content: [{ type: "tool_use", id: "call_" + i,
        name: "Edit", input: { file_path: "src/auth.ts" } }] },
    }));
    const parsed = parseJsonlText(lines.join("\n"));
    expect(parsed.cwd).toBe("/work/public");
    expect(parsed.observations.map(raw => raw.fileCwd)).toEqual([null, "/work/public", null]);
    const { scrubRecord } = await import("../src/functions/privacy.js");
    const rows = parsed.observations.map(raw => buildSyntheticCompression(scrubRecord(raw)));
    await f.kv.set("mem:sessions", "mixed", { id: "mixed", cwd: parsed.cwd, startedAt: parsed.startedAt });
    for (const row of rows) await f.kv.set("mem:obs:mixed", row.id, { ...row, importance: 5 });
    expect(await f.sessions("/work/[REDACTED]/app/src/auth.ts")).toEqual([]);
    expect(await f.sessions("/work/public/src/auth.ts")).toEqual(["mixed"]);
  });

  it("migrates source-only directories before budgeting and keeps explicit unknown directories private", () => {
    const base = buildSyntheticCompression({
      id: "write", sessionId: "s", timestamp: "2026-12-25", hookType: "post_tool_use",
      toolName: "Write", toolInput: { file_path: "src/auth.ts" }, raw: {},
    });
    const old = { ...base, source: { ...base.source!, fileCwd: "/work/b" } };
    const plan = budgetImportedObservationSources([old, { ...old, id: "unknown", fileCwd: null }]);
    if (!plan.success) throw new Error(plan.error);
    expect(plan.observations.map(row => row.fileCwd)).toEqual(["/work/b", null]);
    expect(rawFromObservationSource(old)?.fileCwd).toBe("/work/b");
    expect(rawFromObservationSource({ ...old, fileCwd: null })?.fileCwd).toBeNull();
    expect(plan.observations.map(row => rawFromObservationSource(row)?.fileCwd)).toEqual(["/work/b", null]);
    for (const row of plan.observations) {
      expect(row.source?.fileCwd).toBeUndefined();
      expect(withoutObservationSource(row)).not.toHaveProperty("fileCwd");
    }
  });

  it("uses a legacy session directory only when it is unambiguous", async ({ onTestFinished }) => {
    const f = fixture();
    onTestFinished(() => f.dedup.stop());
    for (const [id, cwd, firstCwd] of [["a", "/work/a/app"], ["b", "/work/b/app"], ["moved", "/work/a/app", "/old"], ["unknown"]]) {
      await f.kv.set("mem:sessions", id, { id, cwd, firstCwd, project: "app", startedAt: "2026-12-25" });
      await f.kv.set("mem:obs:" + id, "obs", { id: "obs", files: ["src/auth.ts"], title: "test", importance: 6 });
    }
    expect(await f.sessions("/work/a/app/src/auth.ts")).toEqual(["a"]);
    expect(await f.sessions("src/auth.ts")).toEqual(["a", "b", "moved", "unknown"]);
  });
});

describe("files of a tool input", () => {
  it("lists every file that a patch names once", () => {
    const command = patch(
      "*** Update File: src/auth.ts",
      "@@",
      "-old",
      "+new",
      "*** Add File: test/auth.test.ts",
      "+content",
      "*** Delete File: src/legacy.ts",
      "*** Update File: src/old-name.ts",
      "*** Move to: src/new-name.ts",
      "*** Update File: src/auth.ts",
    );
    const files = ["src/auth.ts", "test/auth.test.ts", "src/legacy.ts", "src/old-name.ts", "src/new-name.ts"];

    expect(filesOf("apply_patch", { command })).toEqual(files);
    expect(filesOf("apply_patch", command)).toEqual(files);
  });

  it("does not take file names from a patch that is only quoted in the input", () => {
    const content = patch("*** Update File: src/example.ts");

    expect(filesOf("Write", { file_path: "docs/patches.md", content })).toEqual(["docs/patches.md"]);
    expect(filesOf("write", JSON.stringify({ filePath: "docs/patches.md", content }))).toEqual(["docs/patches.md"]);
    expect(filesOf("workflow_dispatch", { prompt: content })).toEqual([]);
  });

  it("treats search paths in JSON text like search paths in an object", () => {
    expect(filesOf("grep", JSON.stringify({ pattern: "token", path: "/home/me/app/src" }))).toEqual([]);
    expect(filesOf("lookup", JSON.stringify({ query: "token", path: "/home/me/app/src" }))).toEqual([]);
  });

  it("drops a line selector only from a path that Oh My Pi reads", () => {
    const selectors = [
      ":50", ":50-", ":50+150", ":-60", ":5-16,960-973", ":L5-L16", ":5..16",
      ":raw", ":2-4:raw", ":raw:2-4", ":conflicts", ":img",
    ];

    for (const selector of selectors) {
      expect(filesOf("read", JSON.stringify({ path: `src/auth.ts${selector}` })), selector).toEqual(["src/auth.ts"]);
    }
    for (const path of ["C:\\app\\new.ts", "logs/2026-12-25T10:00:00.log", "file:///home/me/app/src/auth.ts"]) {
      expect(filesOf("read", JSON.stringify({ path }))).toEqual([path]);
    }
    const file = "docs/release:12";
    expect(filesOf("write", JSON.stringify({ path: file, content: "x" }))).toEqual([file]);
    expect(filesOf("read", JSON.stringify({ filePath: file }))).toEqual([file]);
    expect(filesOf("read", { path: file })).toEqual([file]);
    expect(filesOf("Write", { file_path: file, content: "x" })).toEqual([file]);
  });

  it("keeps a path before the cut of long JSON text and drops one that was cut", () => {
    const filePath = "C:\\app\\src\\new.ts";
    const edit = JSON.stringify({ replaceAll: false, oldString: 'say "hi"', filePath, newString: "line\n".repeat(2000) });
    const write = JSON.stringify({ content: "x".repeat(3970), filePath });
    const huge = JSON.stringify({ filePath, content: "x".repeat(10_000_000) });

    expect(filesOf("edit", edit.slice(0, 4000))).toEqual([filePath]);
    expect(filesOf("edit", `${edit.slice(0, 4000)}\n[...truncated]`)).toEqual([filePath]);
    expect(filesOf("write", write.slice(0, 4000))).toEqual([]);
    expect(filesOf("write", huge.slice(0, -1))).toEqual([filePath]);
  });

  it("reads JSON text with spaces and escapes, also when it was cut", () => {
    const create = String.raw`
{
  "overwrite" : true ,
  "path": "docs/\u4ed5\u69d8.md",
  "content": "\ud83d\ude80"
}`;
    const edit = String.raw`{ "input": "*** Begin Patch\n*** Add File: docs/\u4ed5\u69d8.md\n+x\n*** Delete File: docs/\u65e7.md\n*** End Patch" }`;

    expect(filesOf("create", create)).toEqual(["docs/仕様.md"]);
    expect(filesOf("create", create.slice(0, create.indexOf("\\ude80") + 3))).toEqual(["docs/仕様.md"]);
    expect(filesOf("create", create.slice(0, create.indexOf("\\u69d8") + 3))).toEqual([]);
    expect(filesOf("create", String.raw`{"path":"docs/a.md\ndocs/b`)).toEqual([]);
    expect(filesOf("create", '{"path": "src/auth.ts", "content": "a raw\ttab')).toEqual(["src/auth.ts"]);
    expect(filesOf("apply_patch", edit)).toEqual(["docs/仕様.md", "docs/旧.md"]);
    expect(filesOf("apply_patch", edit.slice(0, edit.indexOf("\\u65e7") + 3))).toEqual(["docs/仕様.md"]);
  });

  it("does not mistake a nested field of cut text for the input's own path", () => {
    for (const indent of [0, 2]) {
      const input = JSON.stringify({ request: { path: "/v1/users", body: "x".repeat(4000) } }, null, indent);

      expect(filesOf("call_api", input)).toEqual([]);
      expect(filesOf("call_api", input.slice(0, 4000))).toEqual([]);
    }
  });

  it("lists the files of a cut patch up to the last complete line", () => {
    const lines = patch("*** Add File: src\\new.ts", "+export {};", "*** Update File: src/auth.ts", "@@", "-old", "+new");

    for (const patchText of [lines, lines.replaceAll("\n", "\r\n")]) {
      for (const input of [JSON.stringify({ patchText }), patchText]) {
        const cut = input.slice(0, input.indexOf("auth.ts") + 2);

        expect(filesOf("apply_patch", input)).toEqual(["src\\new.ts", "src/auth.ts"]);
        expect(filesOf("apply_patch", cut)).toEqual(["src\\new.ts"]);
        expect(filesOf("apply_patch", `${cut}\n[...truncated]`)).toEqual(["src\\new.ts"]);
      }
    }
  });

  it("has no files for a prompt, plain text, a URI or a glob", () => {
    expect(filesOf("conversation", JSON.stringify({ path: "src/auth.ts", mode: "validate" }))).toEqual([]);
    expect(filesOf("Bash", "cat src/auth.ts")).toEqual([]);
    expect(filesOf("Bash", "{ cat src/auth.ts; }")).toEqual([]);
    expect(filesOf("read", JSON.stringify({ path: "https://example.com/docs/page.html" }))).toEqual([]);
    expect(filesOf("write", JSON.stringify({ path: "xd://mcp__linear_create_issue", content: "{}" }))).toEqual([]);
    expect(filesOf("lsp", JSON.stringify({ action: "diagnostics", file: "src/**/*.ts" }))).toEqual([]);
  });

  it("redacts private text that JSON escapes hid in the input", () => {
    const escaped = (input: unknown) => JSON.stringify(input).replaceAll("<", "\\u003c");
    const write = escaped({ path: "<private>client</private>/notes.md", content: "x" });

    expect(filesOf("write", write)).toEqual(["[REDACTED]/notes.md"]);
    expect(filesOf("write", write.slice(0, -3))).toEqual(["[REDACTED]/notes.md"]);
    const nested = "[".repeat(20_000) + "]".repeat(20_000);
    expect(filesOf("write", write.replace('"x"', nested))).toEqual(["[REDACTED]/notes.md"]);
    expect(filesOf("apply_patch", escaped({ input: patch("<private>", "*** Add File: client.ts", "</private>") }))).toEqual([]);
  });

  it("redacts private text that JSON escapes hid in a batch of paths", () => {
    const escaped = (input: unknown) => JSON.stringify(input).replaceAll("<", "\\u003c");

    expect(filesOf("read", escaped({ file_path: "<private>client</private>/a.md" }))).toEqual(["[REDACTED]/a.md"]);
    expect(filesOf("read", escaped({ file_paths: ["<private>client</private>/a.md", "src/b.md"] }))).toEqual([
      "[REDACTED]/a.md",
      "src/b.md",
    ]);
  });
});
