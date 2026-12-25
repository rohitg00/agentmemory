import { describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { buildSyntheticCompression } from "../src/functions/compress-synthetic.js";
import { registerFileIndexFunction } from "../src/functions/file-index.js";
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
});
