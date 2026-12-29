import { createHash } from "node:crypto";
import { EvidenceIndex, type EvidenceDocument } from "../../../src/state/evidence-index.js";
import { sliceUtf16Safe } from "../../../src/utils/utf16.js";
import { cachedInputCounter } from "./compact-text.js";

export interface Trajectory {
  id: string;
  domain: string;
  goal: string;
  states: { accessibility_tree: string | null; action: string | null }[];
}

export interface V2Question {
  id: string;
  domain: string;
  question: string;
  image: string | null;
  answer: string;
  eval_function: string;
}

export type TrajectoryView = "raw" | "changes";

const roles = new Set("heading button link option columnheader tab treeitem dialog combobox textbox radio checkbox menuitem".split(" "));

function label(line: string) {
  const text = line.trim().replace(/^\[\d+\]\s*/, "")
    .replace(/, (?:clickable|focused|visible|focusable|editable|multiline|selected=false|expanded=false|disabled=false|readonly)(?=,|$)/g, "");
  if (!text || /^(?:generic|status|alert|log|navigation|region)[, ]+(?:live|''(?:,|$))/.test(text)) return "";
  const match = /^([\w-]+)\s+'(.*)'(?:, (.*))?$/.exec(text);
  if (!match) return text.includes("live='") || text.includes("additions text") ? "" : text;
  const role = match[1].toLowerCase();
  const name = [match[2], match[3]].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return name && roles.has(role) ? role + " " + name : name;
}

function blocks(lines: string[]) {
  const result: string[] = [];
  let block = "";
  for (let line of lines) {
    if (block && block.length + 1 + line.length > 1200) {
      result.push(block);
      block = "";
    }
    while (line.length > 1200) {
      const space = line.lastIndexOf(" ", 1200);
      const head = sliceUtf16Safe(line, space > 600 ? space : 1200);
      result.push(head);
      line = line.slice(head.length).trimStart();
    }
    if (line) block += (block ? "\n" : "") + line;
  }
  if (block) result.push(block);
  return result;
}

// A changed neighbor catches reordered menu entries even if every label was already visible.
function changes(lines: string[], previous: Set<string>) {
  const next = new Set<string>();
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, i) => {
    const pair = (lines[i - 1] ?? "") + "\0" + line;
    next.add(pair);
    if (!previous.has(pair)) keep.fill(1, Math.max(0, i - 2), i + 3);
  });
  return { next, visible: lines.filter((_, i) => keep[i]) };
}

export function trajectoryBlocks(trace: Trajectory, view: TrajectoryView) {
  const documents: string[] = [];
  const seen = new Set<string>();
  const goal = sliceUtf16Safe(trace.goal.trim().replace(/\s+/g, " "), 260);
  let page = "", previous = new Set<string>();
  trace.states.forEach((state, step) => {
    if (!state.accessibility_tree) return;
    const tree = state.accessibility_tree.split(/\r?\n/);
    const title = sliceUtf16Safe(view === "raw" ? tree[0].trim() : label(tree[0]), 180);
    const heading = (title ? title + "\n" : "") + (goal ? "Task: " + goal + "\n" : "");
    // The following state records the action taken in this observation.
    // Only the operation and the element's visible label are useful here.
    const target = /^(\w+)\(['"]?(\d+)['"]?\s*[,)]/.exec(trace.states[step + 1]?.action ?? "");
    let action = "";
    const lines: string[] = [];
    for (let i = 1; i < tree.length; i++) {
      const line = view === "raw" ? tree[i] : label(tree[i]);
      if (!line) continue;
      if (view === "changes" && target && tree[i].trimStart().startsWith("[" + target[2] + "] ")) {
        action = "Action: " + target[1] + " " + sliceUtf16Safe(line, 180) + "\n";
      }
      if (view === "raw" || lines.at(-1) !== line) lines.push(line);
    }
    let content = lines;
    if (view === "changes") {
      const diff = changes(lines, title === page ? previous : new Set());
      previous = diff.next;
      page = title;
      content = diff.visible;
    }
    const parts = blocks(content);
    if (!parts.length && (action || (title && !lines.length))) parts.push("");
    parts.forEach((part, i) => {
      const header = heading + (i ? "" : action);
      // Joining detaches short excerpts from slices of the original accessibility tree.
      const body = header && part ? [header, part].join("\n") : header || part;
      if (view === "changes") {
        if (seen.has(body)) return;
        seen.add(body);
      }
      documents.push(body);
    });
  });
  return documents;
}

// Preserve new page names, goals and actions even when the visible controls match
// another screen. Commit the seen lines only after the excerpt fits the budget.
function distinctExcerpt(content: string, headings: Set<string>, lines: Set<string>) {
  const split = content.indexOf("\n\n");
  const header = (split < 0 ? content : content.slice(0, split)).trimEnd().split("\n");
  const body = split < 0 ? [] : content.slice(split + 2).split("\n");
  const kept: string[] = [];
  let gap = false;
  for (const line of body) {
    if (lines.has(line)) {
      gap = kept.length > 0;
      continue;
    }
    if (gap) kept.push("…");
    kept.push(line);
    gap = false;
  }
  if (!kept.length && header.every(line => headings.has(line))) return;
  const title = header.filter((line, i) => !i || !headings.has(line)).join("\n");
  return { text: kept.length ? title + "\n\n" + kept.join("\n") : title, header, body };
}

type PageMatch = Pick<EvidenceDocument, "id" | "content"> & { owner?: number };

function navigation(texts: readonly string[]) {
  const titles = new Set<string>(), actions = new Set<string>();
  let task = "";
  for (const text of texts) {
    const end = text.indexOf("\n\n");
    const header = end < 0 ? text.trimEnd() : text.slice(0, end);
    for (const line of header.split("\n")) {
      if (line.startsWith("Task: ")) task ||= line;
      else if (line.startsWith("Action: ")) actions.add(line);
      else if (line) titles.add(line);
    }
  }
  const content = [...titles, ...actions].join("\n");
  const summary = [task, content].filter(Boolean).join("\n");
  // A truncated control label can change the meaning of an action.
  const end = summary.length > 3200 ? Math.max(0, summary.lastIndexOf("\n", 3200)) : summary.length;
  return { content, summary: summary.slice(0, end) };
}

function pageRanking(sources: ReadonlyMap<string, readonly string[]>, documents: EvidenceDocument[], owners: Uint32Array) {
  const traces = Array.from(sources.values(), navigation);
  const headings = new EvidenceIndex(traces.map(({ content }, i) => ({ id: String(i), content })));
  const summaries = traces.map(({ summary }, owner) => ({ id: "summary-" + owner, owner, content: summary }));
  let end = 0;
  const tails = Array.from(sources.values(), texts => {
    const start = end;
    end += texts.length;
    return documents.slice(Math.max(start, end - 18), end);
  });

  return (question: string, hits: ReturnType<EvidenceIndex["search"]>, allowed: Uint8Array): PageMatch[] => {
    const pages = headings.search(question, 32, i => !!allowed[i]);
    if (!pages.length) return hits;
    const support = new Map(pages.map(row => [Number(row.id), row.score / pages[0].score]));
    for (const hit of hits) hit.score *= 1 + 0.6 * (support.get(owners[Number(hit.id)]) ?? 0);
    hits.sort((a, b) => b.score - a.score);

    // The last page may show a result without repeating the query terms.
    // Keep direct matches first and charge all extra excerpts to the same budget.
    const front: PageMatch[] = hits.slice(0, 50);
    const covered = new Set(front.map(doc => doc.id));
    for (const page of pages.slice(0, 2)) {
      for (const doc of tails[Number(page.id)]) {
        if (!covered.has(doc.id)) front.push(doc);
        covered.add(doc.id);
      }
    }
    for (const page of pages.slice(0, 10)) {
      const summary = summaries[Number(page.id)];
      if (summary.content) front.push(summary);
    }
    return front.concat(hits.slice(50).filter(hit => !covered.has(hit.id)));
  };
}

export function createTrajectorySearch(sources: ReadonlyMap<string, readonly string[]>, view: TrajectoryView) {
  const known = new Map<string, number>();
  const documents: EvidenceDocument[] = [];
  const owners = new Uint32Array(Array.from(sources.values()).reduce((n, texts) => n + texts.length, 0));
  for (const [id, texts] of sources) {
    const owner = known.size;
    known.set(id, owner);
    for (const content of texts) {
      documents.push({ id: String(documents.length), content });
      owners[documents.length - 1] = owner;
    }
  }
  // The task repeats on every page. Index it on actions and final states
  // while keeping the original heading available to the reader.
  const index = new EvidenceIndex(documents, view === "raw" ? undefined : (content, i) => {
    if (owners[i + 1] !== owners[i] || content.startsWith("Action: ") || content.includes("\nAction: ")) return content;
    return content.replace(/^([^\n]+\n)?Task: [^\n]*(?:\n|$)/, "$1");
  });
  const rerank = view === "changes" ? pageRanking(sources, documents, owners) : undefined;
  const counter = cachedInputCounter();
  return (question: string, history: readonly string[], limit: number) => {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid context token limit");
    const start = performance.now();
    const cpu = process.cpuUsage();
    if (!history.length) throw new Error("Empty LongMemEval-V2 history");
    const allowed = new Uint8Array(known.size);
    for (const id of history) {
      const i = known.get(id);
      if (i === undefined || allowed[i]) throw new Error("Invalid LongMemEval-V2 history");
      allowed[i] = 1;
    }
    const filter = history.length === known.size ? undefined : (i: number) => !!allowed[owners[i]];
    const matches = index.search(question, rerank ? 200 : 400, filter);
    const hits: PageMatch[] = rerank ? rerank(question, matches, allowed) : matches;
    const searchMs = performance.now() - start;
    const searchCpu = process.cpuUsage(cpu);
    const packed: string[] = [];
    const headings = new Set<string>(), lines = new Set<string>();
    let cost = 0, misses = 0;
    for (const hit of hits) {
      if (!allowed[hit.owner ?? owners[Number(hit.id)]]) throw new Error("Result outside LongMemEval-V2 history");
      const excerpt = view === "changes"
        ? distinctExcerpt(hit.content, headings, lines)
        : { text: hit.content, header: [], body: [] };
      if (!excerpt) continue;
      const addition = (packed.length ? "\n\n" : "") + excerpt.text;
      const tokens = counter.count(addition);
      if (cost + tokens > limit) {
        if (++misses === 5) break;
        continue;
      }
      cost += tokens;
      for (const line of excerpt.header) headings.add(line);
      for (const line of excerpt.body) lines.add(line);
      packed.push(excerpt.text);
    }
    let text = packed.join("\n\n");
    let tokens = counter.recount(text);
    while (tokens > limit) {
      packed.pop();
      text = packed.join("\n\n");
      tokens = counter.recount(text);
    }
    const { user, system } = process.cpuUsage(cpu);
    return { packed, tokens, searchMs, searchCpuMs: (searchCpu.user + searchCpu.system) / 1000,
      totalMs: performance.now() - start, totalCpuMs: (user + system) / 1000,
      digest: createHash("sha256").update(text).digest("hex") };
  };
}

function normalize(text: string) {
  return text.normalize("NFC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
}

// Only a text-presence diagnostic. Ordering, negation and answer correctness require the official evaluator.
export function phraseCoverage(row: V2Question, packed: string[]) {
  if (row.image || !/^norm_phrase_set_match(?:_ordered)?\|/.test(row.eval_function)) return null;
  const separators = /\|separators=([^|]+)\|/.exec(row.eval_function)?.[1];
  if (separators !== ";" && separators !== ",;") throw new Error("Unrecognized LongMemEval-V2 separator");
  const phrases = new Set(row.answer.split(separators === ";" ? /;/ : /[,;]/).map(normalize).filter(Boolean));
  if (!phrases.size) throw new Error("Empty LongMemEval-V2 reference");
  const entries = packed.flatMap(block => block.split("\n").map(line => " " + normalize(line) + " "));
  const hits = [...phrases].filter(p => entries.some(block => block.includes(" " + p + " "))).length;
  return { hits, phrases: phrases.size, complete: hits === phrases.size };
}
