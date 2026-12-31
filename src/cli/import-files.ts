import { extname } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { getAgentId } from "../config.js";
import { hookAgentId } from "../hooks/_endpoint.js";
import { fingerprintId } from "../state/schema.js";
import type { Memory } from "../types.js";
import { knownAgents } from "./connect/index.js";
import { clean, importCommandEnv, importOptions, importProject, saveMemories, validateTarget } from "./import-common.js";
import { conversationSources, parseConversation, pendingPromptSelector, reconcileTurns } from "./import-conversations.js";
import { recoverPendingPrompts } from "./capture.js";
import { filterImportText, readImportFile, scrubImportText } from "./import-input.js";
import { parseRecords, recordSources } from "./import-records.js";

const notes = ["markdown", "text"];
const aliases = new Map([["gemini-cli", "gemini"], ["copilot-cli", "copilot"], ["md", "markdown"], ["txt", "text"]]);
const conversations = new Set<string>(conversationSources);
const agents = new Set([...knownAgents(), ...conversationSources.filter(name => name !== "messages")]);
const formats = new Set([...agents, ...recordSources, ...conversationSources, ...notes, ...aliases.keys()]);

export const IMPORT_HELP = `Usage: agentmemory import <source> <file> [options]
       agentmemory import entire [options]

  Notes          markdown, text or an agent name with a .md, .mdc or .txt file
  Memory exports ${recordSources.join(", ")}
  User turns     ${conversationSources.join(", ")}
  Checkpoints    entire (run agentmemory import entire --help)
  Agent names    ${knownAgents().join(", ")}

  --reconcile-turns    Preview Codex JSONL[.zst] with --project, --session, --from and --to (ISO timestamps)
  --recover-pending    Retry matching masked v1 prompts in the local queue with --reconcile-turns --expect-preview <fingerprint>
  --dry-run            Preview filtered text offline without writing
  --json               Print counts and, for previews, the selected memories
  --file PATH          Alternative to the positional file path
  --project NAME       Override the current project
  --offset N           Skip N unique candidates (default 0)
  --limit N            Select up to N candidates (default all)
  --expect-preview ID  Stop before saving if the reviewed selection changed
  --require-on-device  Only save with keyword search or local embeddings
  --port N             Local AgentMemory REST port
  --instance N         Local AgentMemory instance

Examples:
  agentmemory import markdown MEMORY.md --dry-run
  agentmemory import json memories.json --project shop --dry-run --json
  agentmemory import codex rollout.jsonl --project shop --limit 10 --dry-run

Review the preview privately. Remove --dry-run to save project memories.
A configured cloud embedding provider can receive filtered text. Repeated
file imports skip identical filtered text in the same project and agent scope.
For isolated servers set AGENT_ID to match before previewing. Use import-jsonl
for Claude Code Replay or the restore API for a full AgentMemory backup.`;

function privateHeader(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => {
    if (item == null || (typeof item === "string" && !item.trim())) return false;
    const name = key.trim().toLowerCase().replace(/[_-]/g, "");
    const flag = typeof item === "object" ? "" : String(item).trim().toLowerCase();
    if (/^(?:is)?(?:private|sensitive|hidden|restricted)$/.test(name) && !["false", "no", "0", "off"].includes(flag)) return true;
    if (/^(?:visibility|privacy)$/.test(name) && /^(private|sensitive|hidden|restricted)$/.test(flag)) return true;
    return privateHeader(item);
  });
}

function closesFence(line: string, fence: string) {
  return line.startsWith(fence) && /^(?:`+|~+)$/.test(line);
}

function markdownBody(text: string): string {
  const start = /^---[ \t]*\n/.exec(text);
  if (!start) return text;
  const body = text.slice(start[0].length);
  const end = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(body);
  const header = body.slice(0, end?.index);
  // A leading divider can precede ordinary Markdown. Never fall back to prose for an ambiguous private header.
  const fence = /^ {0,3}(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:`{3,}[^`\n]*|~{3,}[^\n]*)$/m.exec(header);
  const codeBlock = fence && !/:(?:\s|$)/.test(fence[0]);
  const prefix = codeBlock ? header.slice(0, fence.index) : header;
  const privacyKey = /(?:^[ \t]*(?:-[ \t]+)?|[{,][ \t]*)["']?(?:is[_-]?)?(?:private|sensitive|visibility|hidden|privacy|restricted)["']?[ \t]*:|^[ \t]*\?[ \t]+/im;
  if (!end) {
    const firstField = /^[ \t]*[^#\s][^\n]*?:(?:\s|$)/.test(prefix);
    const flowMap = /^[ \t]*(?:\[[ \t]*)?\{/m.test(prefix);
    if (firstField || flowMap || privacyKey.test(prefix)) throw new Error("Unclosed Markdown front matter.");
    return body;
  }
  if (Buffer.byteLength(header) > 65_536) throw new Error("Expected Markdown front matter up to 64 KiB.");
  if (/^[ \t]*(?:private|sensitive):(?:true|yes|1)\b/im.test(header)) return "";
  try {
    const data: unknown = parseYaml(header, { maxAliasCount: 0, logLevel: "error" });
    if (privateHeader(data)) return "";
    if (Array.isArray(data)) {
      const first = /^[ \t]*([^#\s].*)$/m.exec(header)?.[1];
      if (first && /^-(?:[ \t]|$)/.test(first)) return body;
    } else if (data != null && typeof data !== "object") return body;
  } catch {
    // A code example between dividers may itself contain YAML keys.
    if (codeBlock && !/^[ \t]*[^#\s]/m.test(prefix)) {
      const marker = /`{3,}|~{3,}/.exec(fence[0])![0];
      // A YAML example can contain its own document separator before the closing fence.
      const from = fence.index + fence[0].length;
      const example = body.slice(from);
      for (const match of example.matchAll(/[^\n]*\n|[^\n]+$/g)) {
        if (!closesFence(match[0].trim(), marker)) continue;
        const after = from + match.index + match[0].length;
        if (!privacyKey.test(header.slice(after))) return body;
        break;
      }
    }
    throw new Error("Invalid Markdown front matter. Check the YAML before importing.");
  }
  return body.slice(end.index + end[0].length);
}

function parseNotes(input: string, markdown: boolean): string[] {
  let text = input.replace(/\r\n?/g, "\n");
  if (markdown) text = markdownBody(text);
  // Filter before splitting so a private block can cross paragraphs or list items.
  text = scrubImportText(text).replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const records: string[] = [];
  let paragraph: string[] = [];
  let fence = "";
  let canUnderline = false;
  let indented = false;
  let listIndent = 0;
  const flush = () => {
    canUnderline = false;
    indented = false;
    if (!paragraph.length) return;
    if (records.length >= 100_000) throw new Error("Split notes larger than 100,000 records before importing.");
    records.push(paragraph.join("\n"));
    paragraph = [];
  };
  for (const [raw] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = raw.trim();
    if (fence) {
      paragraph.push(raw.replace(/\n$/, ""));
      if (closesFence(line, fence)) {
        flush();
        fence = "";
      }
      continue;
    }
    const bullet = markdown && /^(?:[-*+]|\d+[.)])\s+/.exec(line);
    const margin = markdown ? raw.slice(0, raw.length - raw.trimStart().length).replace(/\t/g, "    ").length : 0;
    if (bullet) listIndent = margin + bullet[0].length;
    else if (line && margin < listIndent) {
      if (canUnderline && /^(?:=+|-+)$/.test(line)) flush();
      listIndent = 0;
    }
    const codeIndent = markdown && margin >= listIndent + 4;
    if (indented && !codeIndent) flush();
    const content = bullet ? line.slice(bullet[0].length) : line;
    const opening = markdown && /^(`{3,}|~{3,})/.exec(content);
    if (opening && (opening[0][0] === "~" || !content.includes("`", opening[0].length))) {
      flush();
      fence = opening[0];
      paragraph.push(content);
      continue;
    }
    if (markdown && canUnderline && /^ {0,3}(?:=+|-+)[ \t]*\n?$/.test(raw)) {
      canUnderline = false;
      paragraph = [];
      continue;
    }
    const separator = markdown && /^(?:#{1,6}(?:\s|$)|-{3,}$|\*{3,}$|_{3,}$)/.test(content);
    if (!markdown || bullet || !content || separator) flush();
    if (content && !separator) {
      if (!paragraph.length) {
        indented = codeIndent && !bullet;
        canUnderline = !bullet && !indented && !line.startsWith(">");
      }
      paragraph.push(content);
    }
  }
  flush();
  return records;
}

function parseSource(source: string, path: string, input: string): string[] {
  const format = aliases.get(source) ?? source;
  if (notes.includes(format)) return parseNotes(input, format === "markdown");
  if (agents.has(source) && /\.(md|mdc|txt)$/i.test(path)) {
    return parseNotes(input, extname(path).toLowerCase() !== ".txt");
  }
  if (conversations.has(format)) return parseConversation(format, input);
  if (recordSources.some(name => name === format)) return parseRecords(format, input);
  throw new Error("For this agent, supply a .md, .mdc or .txt file. Run agentmemory import --help for other formats.");
}

function* chunks(records: string[]) {
  for (const record of records) {
    // A private block or key may span a chunk boundary.
    const text = filterImportText(record);
    let start = 0;
    while (text.length - start > 8_000) {
      const block = text.slice(start, start + 8_000);
      let end = block.lastIndexOf("\n");
      if (end < 4_000) end = block.lastIndexOf(" ");
      if (end < 4_000) end = /[\uD800-\uDBFF]$/.test(block) ? 7_999 : 8_000;
      yield block.slice(0, end).trim();
      start += end;
    }
    yield text.slice(start).trim();
  }
}

function prepare(records: string[], source: string, project: string, now: string, agentId?: string) {
  const memories: Memory[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  let omitted = 0;
  for (const content of chunks(records)) {
    if (!content.replace(/\[REDACTED(?:_SECRET)?\]/g, "").trim()) {
      omitted++;
      continue;
    }
    const id = fingerprintId("mem", JSON.stringify(agentId ? ["file", project, agentId, content] : ["file", project, content]));
    if (seen.has(id)) {
      duplicates++;
      continue;
    }
    seen.add(id);
    if (seen.size > 100_000) throw new Error("Split exports larger than 100,000 memories before importing.");
    memories.push({
      id, project, ...(agentId ? { agentId } : {}), type: "fact", title: content.replace(/\s+/g, " ").slice(0, 160), content,
      concepts: [source], strength: 4, files: [], sessionIds: [], version: 1, isLatest: true,
      createdAt: now, updatedAt: now, origin: { channel: "import", detail: source, capturedAt: now },
    });
  }
  return { memories, duplicates, omitted };
}

function integer(value: string | undefined, minimum: number, name: string) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < minimum) {
    throw new Error(name + " must be an integer of at least " + minimum + ".");
  }
  return +value;
}

export async function runFileImport({
  base, secret, source, args, dirs, shellEnv = process.env, request = fetch, log = console.log, error = console.error,
}: {
  base: string; secret?: string; source: string; args: string[]; dirs?: string[]; shellEnv?: NodeJS.ProcessEnv;
  request?: typeof fetch; log?: (line: string) => void; error?: (line: string) => void;
}): Promise<number> {
  try {
    if (!formats.has(source)) {
      throw new Error("Unknown import source. Run agentmemory import --help to list formats.");
    }
    const { values, positionals, tokens } = parseArgs({
      args, allowPositionals: true, tokens: true,
      options: { ...importOptions, "reconcile-turns": { type: "boolean" }, "recover-pending": { type: "boolean" }, session: { type: "string" },
        from: { type: "string" }, to: { type: "string" }, file: { type: "string" }, offset: { type: "string" }, "expect-preview": { type: "string" } },
    });
    const flags = tokens.flatMap(t => t.kind === "option" ? [t.name] : []);
    if (new Set(flags).size !== flags.length) throw new Error("Specify each option only once.");
    const path = values.file ?? positionals[0];
    if (!path || path.startsWith("-") || positionals.length !== (values.file === undefined ? 1 : 0)) {
      throw new Error("Specify one local file, e.g. agentmemory import markdown ./MEMORY.md --dry-run.");
    }
    if (values["reconcile-turns"]) {
      const recover = values["recover-pending"];
      const allowed = ["reconcile-turns", "session", "project", "from", "to", "file", "json",
        ...(recover ? ["recover-pending", "expect-preview", "port", "instance"] : ["dry-run"])];
      if (source !== "codex" || !values.project || !values.session || !values.from || !values.to ||
          flags.some(flag => !allowed.includes(flag))) {
        throw new Error("Specify codex, one file, --project, --session, --from and --to");
      }
      const selection = { path, session: values.session, project: values.project, from: values.from, to: values.to };
      if (recover) {
        validateTarget(base, false, values.port, values.instance);
        const expected = values["expect-preview"];
        if (!expected) throw new Error("Recovery requires --expect-preview with the preview fingerprint.");
        // Match exactly the owner the hook queued. The CLI's hydrated
        // process.env can also contain an unrelated daemon-only AGENT_ID.
        const plan = await pendingPromptSelector(selection, expected, hookAgentId(shellEnv));
        const result = await recoverPendingPrompts(base, secret, dirs, request, plan);
        log(JSON.stringify(result));
        return result.confirmed === result.matched ? 0 : 1;
      }
      log(JSON.stringify(await reconcileTurns(selection)));
      return 0;
    }
    if (values["recover-pending"]) throw new Error("--recover-pending requires --reconcile-turns");
    if (values.session !== undefined || values.from !== undefined || values.to !== undefined) throw new Error("Selection requires --reconcile-turns");
    const dryRun = !!values["dry-run"];
    validateTarget(base, dryRun, values.port, values.instance, values["data-dir"]);
    const offset = integer(values.offset, 0, "--offset") ?? 0;
    const limit = integer(values.limit, 1, "--limit");
    const project = importProject(values.project, importCommandEnv(shellEnv));
    if (clean(project) !== project) throw new Error("Specify a valid --project name.");
    if (project.length > 256) throw new Error("File import project names are limited to 256 characters.");
    const agentId = getAgentId();
    if (agentId && (agentId === "*" || clean(agentId) !== agentId)) throw new Error("Specify a valid AGENT_ID.");
    const now = new Date().toISOString();
    const input = await readImportFile(path);
    const records = parseSource(source, path, input);
    const { memories: all, duplicates, omitted } = prepare(records, source, project, now, agentId);
    const memories = all.slice(offset, limit === undefined ? undefined : offset + limit);
    const previewId = fingerprintId("preview", JSON.stringify([source, project, agentId, memories.map(m => m.id)]));
    if (values["expect-preview"] !== undefined && values["expect-preview"] !== previewId) {
      throw new Error("The selected memories changed. Run --dry-run again before saving. No memories sent.");
    }
    const { imported, skipped } = dryRun || !memories.length ? { imported: 0, skipped: 0 }
      : await saveMemories(base, secret, memories, now, request, !!values["require-on-device"], true);
    if (values.json) {
      log(JSON.stringify({ source, project, agentId, dryRun, candidates: all.length, selected: memories.length,
        duplicates, omitted, imported, skipped, ...(dryRun ? { memories, previewId } : {}) }));
    } else {
      if (dryRun) memories.forEach((memory, i) => log("[" + (offset + i + 1) + "] " + memory.content + "\n"));
      const summary = dryRun ? "preview only, nothing written" : imported + " saved, " + skipped + " already present";
      if (dryRun) log("To verify the selection on save, add --expect-preview " + previewId);
      log(project + (agentId ? " (" + agentId + ")" : "") + ": " + memories.length + " of " + all.length + " selected, " + duplicates +
        " duplicates, " + omitted + " empty or redacted. " + summary + ".");
    }
    return 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) {
      error("Invalid import options. Run agentmemory import --help for usage.");
    } else {
      error(err instanceof Error ? err.message : "File import failed.");
    }
    return 1;
  }
}
