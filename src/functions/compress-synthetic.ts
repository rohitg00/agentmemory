import type {
  RawObservation,
  CompressedObservation,
  ObservationType,
} from "../types.js";
import { ownWordsFirst } from "../capture/editor-notes.js";
import { stableStringify } from "../capture/event-id.js";
import { createObservationSource, normalizeFileCwd } from "./observation-source.js";
import { stripPrivateData } from "./privacy.js";
import { sliceUtf16Safe } from "../utils/utf16.js";

function inferType(
  toolName: string | undefined,
  hookType: string,
): ObservationType {
  if (hookType === "post_tool_failure") return "error";
  if (hookType === "prompt_submit") return "conversation";
  if (hookType === "subagent_stop" || hookType === "task_completed")
    return "subagent";
  if (hookType === "notification") return "notification";

  if (!toolName) return "other";
  // Normalize camelCase and kebab-case into word chunks so we can match
  // substrings like "WebFetch" -> "web" / "fetch".
  const n = toolName
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
  const hasWord = (word: string) =>
    new RegExp(`(^|_)${word}(_|$)`).test(n) ||
    n === word ||
    n.endsWith(word) ||
    n.startsWith(word);
  if (["fetch", "http", "web"].some(hasWord)) return "web_fetch";
  if (["grep", "search", "glob", "find"].some(hasWord)) return "search";
  if (["bash", "shell", "exec", "run"].some(hasWord)) return "command_run";
  if (["edit", "update", "patch", "replace"].some(hasWord)) return "file_edit";
  if (["write", "create"].some(hasWord)) return "file_write";
  if (["read", "view"].some(hasWord)) return "file_read";
  if (["task", "agent"].some(hasWord)) return "subagent";
  return "other";
}

const SEARCH_TOOL_PATTERN = /grep|glob|search|find|^ls$|list/i;
const PATCH_TOOL_PATTERN = /(?<!dis)patch$/i;
// A patch can be cut inside a header, so a header only counts with its line end. The truncation
// marker brings a line end of its own.
const PATCH_FILE_HEADER =
  /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)\r?\n(?!\[\.\.\.truncated\]$)/gm;
// The string part only matches what JSON allows, so JSON.parse takes it once its quote is closed.
const LEADING_FIELD =
  /\s*[{,]\s*"([^"\\]*)"\s*:\s*(?:("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)("?)|[^\s"{[,}][^"{[,}]*)/gy;
// Oh My Pi puts more than file names into its path fields: lines ("src/auth.ts:50-200"), web pages,
// MCP tools ("xd://mcp__linear_create_issue") and globs.
const LINE_SELECTOR = /(?::(?:raw|conflicts|img|[-L]?\d[\dL.,+-]*))+$/i;
const URI_OR_GLOB = /^(?!file:)[a-z][\w+.-]+:\/\/|\*/i;

function inputFields(input: unknown): Record<string, unknown> {
  if (typeof input !== "string") {
    return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  }
  if (!/^\s*\{/.test(input)) return { input };
  let fields: Record<string, unknown> = {};
  try {
    fields = JSON.parse(input) as Record<string, unknown>;
  } catch {
    // OpenCode, Pi and the failure hook cut the JSON text at a length limit. Read the fields up
    // to the cut or the first nested value. The value at the cut keeps only its complete lines,
    // so half a path is dropped and a patch still names its first files. The slice keeps a huge
    // value from overflowing the regex stack.
    for (const [, key, text, closed] of input.slice(0, 100_000).matchAll(LEADING_FIELD)) {
      if (text === undefined) continue;
      const value = JSON.parse(`${text}"`) as string;
      fields[key] = closed ? value : value.slice(0, value.lastIndexOf("\n") + 1);
    }
  }
  // The text was scrubbed as it came, and an escape like \u003cprivate\u003e hides a tag there.
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") fields[key] = stripPrivateData(value);
  }
  return fields;
}

function extractFiles(toolName: string | undefined, input: unknown): string[] {
  // Hermes, OpenClaw, Pi and Oh My Pi send a finished turn as this tool, with the prompt as input.
  if (toolName === "conversation") return [];
  const o = inputFields(input);
  const isSearch =
    (toolName !== undefined && SEARCH_TOOL_PATTERN.test(toolName)) ||
    typeof o["pattern"] === "string" ||
    typeof o["query"] === "string";
  const keys = isSearch
    ? ["file_path", "filepath", "filePath", "notebook_path"]
    : ["file_path", "filepath", "path", "filePath", "file", "notebook_path"];
  // Oh My Pi's extension sends JSON text, and only its read tool selects lines. Its write tool
  // creates a file that is named "release:12".
  const selectsLines = toolName === "read" && typeof input === "string";
  const out = new Set<string>();
  for (const key of keys) {
    const v = o[key];
    if (typeof v !== "string" || v.length >= 512 || v.includes("\n") || URI_OR_GLOB.test(v)) continue;
    const file = selectsLines && key === "path" ? v.replace(LINE_SELECTOR, "") : v;
    if (file) out.add(file);
  }
  if (toolName !== undefined && PATCH_TOOL_PATTERN.test(toolName)) {
    for (const v of Object.values(o)) {
      if (typeof v !== "string") continue;
      for (const match of v.matchAll(PATCH_FILE_HEADER)) {
        const file = match[1].trim();
        if (file.length > 0 && file.length < 512) out.add(file);
      }
    }
  }
  // Tools that read several files at once, such as Rovo's open_files.
  const many = o["file_paths"];
  if (Array.isArray(many)) {
    for (const item of many) {
      if (typeof item !== "string") continue;
      // inputFields scrubs only top-level strings, so a list item decoded from JSON text is
      // scrubbed here.
      const v = stripPrivateData(item);
      if (v && v.length < 512 && !v.includes("\n") && !URI_OR_GLOB.test(v)) out.add(v);
    }
  }
  return [...out];
}

function stringifyForNarrative(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  try {
    // HTTP and spool replay can deliver identical tool objects in different key orders.
    return stableStringify(v);
  } catch {
    return String(v);
  }
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  if (n <= 1) return sliceUtf16Safe(s, n);
  return sliceUtf16Safe(s, n - 1) + "\u2026";
}

export function syntheticNarrative(text: string): string {
  return truncate(text, 400);
}

function keepEnds(s: string, n: number): string {
  if (s.length <= n) return s;
  let head = Math.ceil((n - 1) / 2);
  let tail = s.length - (n - 1 - head);
  if (/[\uD800-\uDBFF]/.test(s[head - 1])) head--;
  if (/[\uDC00-\uDFFF]/.test(s[tail])) tail++;
  return s.slice(0, head) + "\u2026" + s.slice(tail);
}

export function buildSyntheticCompression(
  raw: RawObservation,
  cwd = raw.fileCwd,
): CompressedObservation {
  const toolName = raw.toolName ?? raw.hookType;
  const inputStr = stringifyForNarrative(raw.toolInput);
  const outputStr = stringifyForNarrative(raw.toolOutput);
  const promptStr = ownWordsFirst(raw.userPrompt ?? "");
  const responseStr = keepEnds(raw.assistantResponse ?? "", 400);
  const files = extractFiles(raw.toolName, raw.toolInput);
  const source = createObservationSource(raw);

  const narrativeParts = [promptStr, inputStr, outputStr, responseStr].filter(
    (s) => s.length > 0,
  );
  const payload = source.payload;
  if (narrativeParts.length === 0 && payload != null &&
      (typeof payload !== "object" || Object.keys(payload).length > 0)) {
    narrativeParts.push(stringifyForNarrative(payload));
  }

  const result: CompressedObservation = {
    id: raw.id,
    sessionId: raw.sessionId,
    timestamp: raw.timestamp,
    compressedAt: new Date().toISOString(),
    type: inferType(toolName, raw.hookType),
    title: truncate(toolName || "observation", 80),
    subtitle: inputStr ? truncate(inputStr, 120) : undefined,
    facts: [],
    narrative: syntheticNarrative(narrativeParts.join(" | ")),
    concepts: [],
    files,
    importance: 5,
    confidence: 0.3,
    source,
  };
  // Model compression may discover files later, even for shell commands.
  if (cwd !== undefined) result.fileCwd = normalizeFileCwd(cwd);
  if (raw.modality) result.modality = raw.modality;
  if (raw.imageData) result.imageData = raw.imageData;
  if (raw.agentId) result.agentId = raw.agentId;
  if (raw.origin) result.origin = raw.origin;
  if (raw.captureKey) result.captureKey = raw.captureKey;
  return result;
}
