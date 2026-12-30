import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { knownAgents } from "../src/cli/connect/index.js";
import { IMPORT_HELP, runFileImport } from "../src/cli/import-files.js";
import type { Memory } from "../src/types.js";

const base = "http://127.0.0.1:3111";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "am-file-import-"));
  vi.stubEnv("AGENTMEMORY_PROJECT_NAME", "shop");
  vi.stubEnv("AGENT_ID", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function file(name: string, value: string | Buffer) {
  const path = join(dir, name);
  writeFileSync(path, value);
  return path;
}

function receiver(isolatedImportAgentId: string | null = null) {
  const saved = new Map<string, Memory>();
  const batches: number[] = [];
  const request = vi.fn(async (url: Request | URL | string, init?: RequestInit) => {
    if (String(url).endsWith("/livez")) return Response.json({ service: "agentmemory", status: "ok" });
    if (String(url).endsWith("/config/flags")) {
      return Response.json({ flags: [], embeddingProvider: "none", supportsImportEmbeddingCheck: true, isolatedImportAgentId });
    }
    const body = JSON.parse(String(init?.body));
    const memories: Memory[] = body.exportData.memories;
    batches.push(memories.length);
    let skipped = 0;
    for (const memory of memories) {
      if (saved.has(memory.id)) skipped++;
      else saved.set(memory.id, memory);
    }
    return Response.json({ success: true, memories: memories.length - skipped, skipped });
  });
  async function invoke(source: string, args: string[], url = base) {
    const log = vi.fn();
    const error = vi.fn();
    const code = await runFileImport({ base: url, secret: "test-only", source, args: [...args, "--json"], request, log, error });
    const output = log.mock.calls[0]?.[0];
    return { code, output: output && JSON.parse(output), error: error.mock.calls[0]?.[0] };
  }
  return { invoke, request, batches, saved };
}

describe("file imports", () => {
  it("accepts a global data directory without treating it as the import file", async () => {
    const r = receiver();
    const path = file("note.md", "# Rule\n\nKeep retries bounded.\n");
    const { code, output, error } = await r.invoke("markdown", ["--data-dir", dir, path, "--dry-run"]);
    expect(error).toBeUndefined();
    expect(code).toBe(0);
    expect(output).toMatchObject({ dryRun: true, selected: 1, imported: 0 });
    expect(r.request).not.toHaveBeenCalled();
  });

  it.each([
    { args: ["--data-dir="] },
    { args: ["--data-dir", ""] },
    { args: ["--data-dir", " \t "] },
  ])("rejects a blank data directory before contacting the server: $args", async ({ args }) => {
    const r = receiver();
    const path = file("note.md", "# Rule\n\nKeep retries bounded.\n");
    const result = await r.invoke("markdown", [path, ...args]);
    expect(result).toMatchObject({ code: 1, error: "Specify a non-empty value for --data-dir." });
    expect(r.request).not.toHaveBeenCalled();
  });

  it("previews the same filtered notes for every registered agent without contacting a server", async () => {
    const path = file("sensitive-filename.mdc", [
      "\uFEFF---", "description: canary", "---", "# Rules", "- Keep retries bounded",
      "- <private>canary", "", "- nested <private>canary</private></private>",
      "<!-- canary -->", "", "Check queues", "before deploy", "", "Use password=canary",
      "- Keep retries bounded",
    ].join("\r\n"));
    const r = receiver();
    for (const source of knownAgents()) {
      expect(IMPORT_HELP).toContain(source);
      const { code, output } = await r.invoke(source, ["--dry-run", "--file", path], "https://remote.invalid");
      expect(code).toBe(0);
      expect(output).toMatchObject({ source, dryRun: true, duplicates: 1, imported: 0, selected: 3 });
      expect(output.memories.map((m: Memory) => m.content)).toEqual([
        "Keep retries bounded", "Check queues\nbefore deploy", "Use [REDACTED_SECRET]",
      ]);
      expect(JSON.stringify(output)).not.toMatch(/canary|sensitive-filename|test-only/);
    }
    expect(r.request).not.toHaveBeenCalled();
  });

  it("masks complete credentials in notes, provider data and user messages before preview", async () => {
    const r = receiver();
    const note = 'Use password="0123456789abcdefghij private-canary" token=Bearer token-canary key=<private>inside-canary</private>';
    for (const [source, path] of [
      ["markdown", file("note.md", note)],
      ["json", file("record.json", JSON.stringify({ content: note }))],
      ["messages", file("chat.json", JSON.stringify([{ role: "user", content: note }]))],
    ]) {
      const { output } = await r.invoke(source, [path, "--dry-run"]);
      expect(output.memories[0].content).toBe("Use [REDACTED_SECRET] [REDACTED_SECRET] key=[REDACTED]");
      expect(JSON.stringify(output)).not.toContain("canary");
    }
    const secrets = file("credentials.txt", 'API_TOKEN=canary\npassword="canary only"\nBearer token-canary');
    expect((await r.invoke("text", [secrets])).output.selected).toBe(0);
    for (const flag of ["  private: true", 'visibility: "private"', "sensitive: yes", "private:true"]) {
      const path = file("flag.md", "---\n" + flag + "\n---\ncanary");
      expect((await r.invoke("markdown", [path])).output.selected).toBe(0);
    }
    expect(r.request).not.toHaveBeenCalled();
  });

  it("keeps fenced examples intact and recognizes leading Markdown dividers", async () => {
    const r = receiver();
    for (const fence of ["```", "~~~~"]) {
      const snippet = [fence + "sh", "# Build", "  run test", "", "- literal", "API_KEY=canary", fence].join("\n");
      const path = file("guide.md", "---\n\n# Deployment\nKeep retries bounded.\n" + snippet + "\n- Check logs.");
      const { output } = await r.invoke("markdown", [path, "--dry-run"]);
      expect(output.memories.map((m: Memory) => m.content)).toEqual([
        "Keep retries bounded.", snippet.replace("API_KEY=canary", "[REDACTED_SECRET]"), "Check logs.",
      ]);
    }
    expect(r.request).not.toHaveBeenCalled();
  });

  it("selects the first note after empty, commented and unmarked YAML headers", async () => {
    const r = receiver();
    for (const header of ["", "# comment\n", "private:\n", "sensitive: ''\n", "hidden: false\n"]) {
      const path = file("guide.md", "---\n" + header + "---\n\nKeep retries bounded.\n\nNext.");
      const { output } = await r.invoke("markdown", [path, "--limit", "1", "--dry-run"]);
      expect(output).toMatchObject({ candidates: 2, memories: [{ content: "Keep retries bounded." }] });
    }
  });

  it("closes fences that start inside list items before importing later notes", async () => {
    const r = receiver();
    for (const marker of ["- ", "1. "]) {
      const snippet = "```sh\n  # Deploy\n  run test\n  ```";
      const path = file("guide.md", marker + snippet + "\n# Rules\n- Build first\n\n---\n\nCheck logs.");
      const { output } = await r.invoke("markdown", [path, "--dry-run"]);
      expect(output.memories.map((m: Memory) => m.content)).toEqual([snippet, "Build first", "Check logs."]);
    }
  });

  it("keeps inline code separate from later notes when selecting a single list item", async () => {
    const r = receiver();
    const note = "```Use `npm test` locally``` before pushing.";
    const path = file("guide.md", "- " + note + "\n- Check logs.");
    const { output } = await r.invoke("markdown", [path, "--limit", "1", "--dry-run"]);
    expect(output).toMatchObject({ candidates: 2, memories: [{ content: note }] });
  });

  it("excludes private YAML even with quoted keys and rejects malformed headers without leaking text", async () => {
    const r = receiver();
    for (const key of [
      "~~~: topic\nprivate: true", "~~~info: sample\nvisibility: private", "? private\n: true",
      '"private": true', "'sensitive': yes", 'meta: {visibility: "private"}', 'is_private: true',
    ]) {
      const path = file("flag.md", "---\n" + key + "\n---\ncanary");
      expect((await r.invoke("markdown", [path])).output.selected).toBe(0);
    }
    for (const value of [
      "private: true\ncanary", "private: [canary\n---\ncanary", "a: &flag false\nprivate: *flag\n---\ncanary",
      '# metadata\n{"private": true}\ncanary', "\n# metadata\nmeta: {private: true}\ncanary",
    ]) {
      const { code, error } = await r.invoke("markdown", [file("bad.md", "---\n" + value)]);
      expect(code).toBe(1);
      expect(error).not.toContain("canary");
    }
    expect(r.request).not.toHaveBeenCalled();
  });

  it("distinguishes fenced JSON after a leading divider from private front matter", async () => {
    const r = receiver();
    for (const delimiter of ["```", "~~~~"]) {
      const snippet = delimiter + 'json\n{\n  "region": "west"\n}\n' + delimiter;
      const filePath = file("example.md", "---\n\n# Deploy\n\n" + snippet + "\n\nUse a queue.");
      const { output } = await r.invoke("markdown", [filePath, "--dry-run"]);
      expect(output.memories.map((m: Memory) => m.content)).toEqual([snippet, "Use a queue."]);
      const divided = file("divided.md", "---\n\n# Deploy\n\n" + snippet + "\n\n---\nUse a queue.");
      expect((await r.invoke("markdown", [divided, "--dry-run"])).output.memories).toEqual(output.memories.map((m: Memory) =>
        expect.objectContaining({ id: m.id, content: m.content })));
      const hidden = file("private.md", '---\n# metadata\n{"private": true}\n' + snippet);
      expect((await r.invoke("markdown", [hidden])).code).toBe(1);
    }
    expect(r.request).not.toHaveBeenCalled();
  });

  it("keeps a divider before prose and excludes underlined Markdown headings", async () => {
    const r = receiver();
    for (const title of ["---\n\n# Deploy", "Deployment\n====", "Deployment\n----"]) {
      const path = file("guide.md", title + "\n\nNote: Retry once.\n\nMore.");
      const { output } = await r.invoke("markdown", [path, "--limit", "1", "--dry-run"]);
      expect(output).toMatchObject({ candidates: 2, memories: [{ content: "Note: Retry once." }] });
    }
  });

  it("preserves block quotes, list items and indented examples before dividers", async () => {
    const r = receiver();
    for (const [line, rule] of [["> Backup", "---"], ["- Backup", "---"], ["    Backup", "---"], ["Backup", "    ---"]]) {
      const path = file("guide.md", line + "\n" + rule + "\n\nCheck logs.");
      const { output } = await r.invoke("markdown", [path, "--dry-run"]);
      expect(output.memories.map((m: Memory) => m.content)).toEqual([line.trim().replace(/^- /, ""), "Check logs."]);
    }
  });

  it("keeps indented examples separate from a following underlined heading", async () => {
    const r = receiver();
    const path = file("guide.md", "    example\n    continuation\nTitle\n===\n\nKeep this private: use a local file.");
    const { output } = await r.invoke("markdown", [path, "--dry-run"]);
    expect(output.memories.map((m: Memory) => m.content)).toEqual(["example\ncontinuation", "Keep this private: use a local file."]);
  });

  it("can bind a save to the exact reviewed selection without storing preview state", async () => {
    const r = receiver();
    const path = file("growing.txt", "Initial");
    const preview = await r.invoke("text", [path, "--dry-run"]);
    const args = [path, "--expect-preview", preview.output.previewId];
    expect(preview.output.previewId).toMatch(/^preview_[0-9a-f]+$/);
    writeFileSync(path, "Initial\nNew turn");
    expect((await r.invoke("text", args)).error).toContain("changed");
    expect((await r.invoke("text", [...args, "--limit", "1", "--project", "other"])).code).toBe(1);
    expect(r.request).not.toHaveBeenCalled();
    expect((await r.invoke("text", [...args, "--limit", "1"])).output.imported).toBe(1);
    expect([...r.saved.values()].map(m => m.content)).toEqual(["Initial"]);
  });

  it("measures continuation paragraphs relative to the list item", async () => {
    const r = receiver();
    const path = file("guide.md", "- Rollback procedure:\n\n    Reverse the migration.\n  Restart the workers.");
    const { output } = await r.invoke("markdown", [path, "--offset", "1", "--limit", "1", "--dry-run"]);
    expect(output).toMatchObject({ candidates: 2, memories: [{ content: "Reverse the migration.\nRestart the workers." }] });
  });

  it("keeps Markdown sections and list continuations adjacent to horizontal rules", async () => {
    const r = receiver();
    const example = "```yaml\nvisibility: public\n```";
    for (const [section, notes] of [
      ["---\n\n# Deploy\n- Restart workers\n- Check health\n", ["Restart workers", "Check health"]],
      ["---\n# Deploy\n" + example + "\n", [example]],
      ["- Rollback:\n\n    Reverse.", ["Rollback:", "Reverse."]],
    ] as const) {
      const path = file("guide.md", section + "\n---\nMonitor.");
      const { output } = await r.invoke("markdown", [path, "--dry-run"]);
      expect(output.memories.map((m: Memory) => m.content)).toEqual([...notes, "Monitor."]);
    }
    const path = file("private.md", "---\n- private: true\n---\ncanary");
    expect((await r.invoke("markdown", [path])).output.selected).toBe(0);
    expect(r.request).not.toHaveBeenCalled();
  });

  it("separates YAML flow metadata from examples containing YAML document markers", async () => {
    const r = receiver();
    const example = "```yaml\n---\nreplicas: 2\n```";
    const path = file("deploy.md", "---\n# Deployment\n" + example + "\n\nMonitor.");
    const result = await r.invoke("markdown", [path, "--dry-run"]);
    expect(result.output.memories.map((m: Memory) => m.content)).toEqual([example, "Monitor."]);
    const metadata = file("flow.md", "---\n[{title: Deployment}, {category: Operations}]\n\n---\nMonitor.");
    expect((await r.invoke("markdown", [metadata, "--dry-run"])).output).toMatchObject({
      candidates: 1, memories: [{ content: "Monitor." }],
    });
  });

  it("tags the destination agent, checks isolated receivers before sending and keeps scoped IDs distinct", async () => {
    const path = file("notes.json", JSON.stringify({ text: "Bound retries.", agentId: "foreign" }));
    const unscoped = await receiver().invoke("json", [path, "--dry-run"]);
    const client = receiver("alpha");
    const denied = await client.invoke("json", [path]);
    expect(denied.error).toContain("AGENT_ID");
    expect(client.batches).toEqual([]);
    vi.stubEnv("AGENT_ID", "alpha");
    const preview = await client.invoke("json", [path, "--dry-run"]);
    const memory = preview.output.memories[0];
    expect(memory.agentId).toBe("alpha");
    expect(memory.id).not.toBe(unscoped.output.memories[0].id);
    expect((await client.invoke("json", [path])).output.imported).toBe(1);
    expect(client.saved.get(memory.id)).toEqual(expect.objectContaining({ agentId: "alpha" }));
    expect((await client.invoke("json", [path])).output.skipped).toBe(1);
    vi.stubEnv("AGENT_ID", "beta");
    expect((await client.invoke("json", [path])).error).toContain("AGENT_ID");
    expect(client.batches).toEqual([1, 1]);
    const second = receiver("beta");
    expect((await second.invoke("json", [path])).output.imported).toBe(1);
    expect(second.saved.has(memory.id)).toBe(false);
    const legacy = receiver();
    legacy.request.mockResolvedValueOnce(Response.json({ service: "agentmemory", status: "ok" }))
      .mockResolvedValueOnce(Response.json({ flags: [], embeddingProvider: "none" }));
    expect((await legacy.invoke("json", [path])).error).toContain("same build");
    expect(legacy.batches).toEqual([]);
  });

  it("deduplicates across file names, provider IDs, formats and runs, but isolates projects", async () => {
    const r = receiver();
    const text = file("notes.txt", "Use café\nUse cafe\u0301\nUse CI\n");
    const data = file("a.json", JSON.stringify({ results: [
      { id: "untrusted-id", memory: "Use café", project: "untrusted-project", metadata: { tag: "canary" } },
      { id: "untrusted-id", memory: "Keep the staging DB" },
    ] }));
    const first = await r.invoke("text", [text, "--require-on-device"]);
    expect(first.output).toMatchObject({ imported: 2, duplicates: 1 });
    const second = await r.invoke("json", [data]);
    expect(second.output).toMatchObject({ imported: 1, skipped: 1 });
    expect(second.output).not.toHaveProperty("memories");
    expect((await r.invoke("json", [data, "--project", "infra"])).output.imported).toBe(2);
    expect(r.saved.size).toBe(5);
    expect([...r.saved.values()][0]).toMatchObject({ project: "shop", sessionIds: [], origin: { channel: "import", detail: "text" } });
    const writes = r.request.mock.calls.filter(([, init]) => init?.method === "POST");
    for (const [url, init] of writes) {
      expect(url).toBe(base + "/agentmemory/import");
      expect(String(init?.body)).not.toMatch(/canary|untrusted-/);
      expect(JSON.parse(String(init?.body))).toMatchObject({
        strategy: "skip", expectedEmbeddingProvider: "none", fileImport: true, exportData: { sessions: [], observations: {} },
      });
    }
  });

  it("applies selection to unique filtered candidates and never posts private-only records", async () => {
    const r = receiver();
    const path = file("mem.jsonl", ['"alpha"', '"<private>canary</private>"', '"alpha"', '"second"', '"third"'].join("\n"));
    const args = [path, "--offset=1", "--limit", "1"];
    const preview = await r.invoke("jsonl", [...args, "--dry-run"]);
    expect(preview.output).toMatchObject({ candidates: 3, selected: 1, duplicates: 1, omitted: 1, memories: [{ content: "second" }] });
    expect((await r.invoke("jsonl", args)).output.imported).toBe(1);
    expect([...r.saved.keys()]).toEqual([preview.output.memories[0].id]);
    const empty = receiver();
    const privateNote = file("private.md", "---\nprivate: true\n---\ncanary");
    expect((await empty.invoke("markdown", [privateNote])).output.candidates).toBe(0);
    expect(empty.request).not.toHaveBeenCalled();
  });

  it("filters secrets before splitting long user turns and keeps both ends", async () => {
    const r = receiver();
    const content = "a".repeat(7999) + "𐐀" + "<private>canary</private> end";
    const path = file("chat.json", JSON.stringify([{ role: "assistant", content: "canary" }, { role: "user", content }]));
    const result = await r.invoke("messages", [path]);
    expect(result.output.imported).toBe(2);
    expect([...r.saved.values()].map(m => m.content).join("")).toBe("a".repeat(7999) + "𐐀[REDACTED] end");
    expect(JSON.stringify(r.request.mock.calls)).not.toContain("canary");
  });

  it("validates the complete file before writes and reports batches that finished before a failure", async () => {
    const r = receiver();
    const lines = Array.from({ length: 101 }, (_, id) => JSON.stringify({ text: "Decision " + id })).join("\n");
    const bad = await r.invoke("jsonl", [file("bad.jsonl", lines + "\ncanary")]);
    expect(bad.code).toBe(1);
    expect(bad.error).toContain("102");
    expect(bad.error).not.toContain("canary");
    expect(r.request).not.toHaveBeenCalled();
    const args = [file("good.jsonl", lines)];
    const normal = r.request.getMockImplementation()!;
    r.request.mockImplementation(async (url, init) => {
      if (r.batches.length === 1) throw new Error("canary");
      return normal(url, init);
    });
    const failed = await r.invoke("jsonl", args);
    expect(failed.error).toContain("50 saved");
    expect(failed.error).not.toContain("canary");
    expect(r.request).toHaveBeenCalledTimes(4);
    r.request.mockImplementation(normal);
    expect((await r.invoke("jsonl", args)).output).toMatchObject({ imported: 51, skipped: 50 });
    expect(r.batches).toEqual([50, 50, 50, 1]);
  });

  it("rejects oversized, binary, missing or ambiguous inputs and non-local destinations", async () => {
    const r = receiver();
    const path = file("notes.txt", "example");
    const large = file("large.txt", "");
    truncateSync(large, 32 * 1024 * 1024 + 1);
    for (const args of [[], [path, "--project", "a".repeat(257)], [dir], [path, path], [path, "--file", path], [large], [file("binary", Buffer.from([0xff]))],
      [path, "--port=3211", "--port=3111"], [path, "--offset", "-1"], [path, "--limit", "0"], [path, "--project", ""]]) {
      expect((await r.invoke("text", args)).code).toBe(1);
    }
    expect((await r.invoke("unknown", [path])).code).toBe(1);
    expect((await r.invoke("text", [path], "https://remote.invalid")).code).toBe(1);
    expect(r.request).not.toHaveBeenCalled();
  });
});
