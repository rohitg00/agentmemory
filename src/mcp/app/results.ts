export type View = "list" | "timeline" | "compare" | "map";
export type Fields = Record<string, unknown>;
type Source = { obsId: string; sessionId?: string } | { sessionId: string } | { lessonId: string };

export interface Entry {
  title: string;
  body: string;
  files: string[];
  label: string;
  time?: number;
  source?: Source;
  layer?: string;
  clipped?: boolean;
  anchor?: boolean;
  expandable?: boolean;
  excerpt?: string[];
  group?: string;
  meter?: { value: number; max: number };
}

export interface Page {
  entries: Entry[];
  heading: string;
  notice: string;
  initial: View;
  noun?: string;
  metrics?: { label: string; value: number | string }[];
  graph?: { focus: number; links: { from: number; to: number; relation: string }[] };
}

export type Presenter = (data: Fields, input: Fields) => Page;

export function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

export function text(...values: unknown[]): string {
  for (const value of values) if (typeof value === "string" && value.trim()) return value;
  return "";
}

export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(item => typeof item === "string" && item.trim()) : [];
}

export function time(value: unknown) {
  const ms = typeof value === "number" ? new Date(value).getTime() : Date.parse(text(value));
  return Number.isFinite(ms) ? ms : undefined;
}

export function rows(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(fields).filter(row => Object.keys(row).length > 0) : [];
}

export function entry(title: string, label: string, extra: Partial<Entry> = {}): Entry {
  return { title, label, body: "", files: [], ...extra };
}

export function page(heading: string, entries: Entry[], options: Partial<Page> = {}): Page {
  return { heading, entries: entries.filter(item => item.title), initial: "list", notice: "", ...options };
}

function result(raw: unknown): Entry {
  const row = fields(raw);
  const item = row.observation ? fields(row.observation) : row;
  const obsId = text(row.obsId, item.id);
  const sessionId = text(row.sessionId, item.sessionId);
  const layer = text(row.layer);
  const title = text(item.title, item.content, item.narrative, obsId);
  const narrative = text(item.narrative, item.content);
  const facts = [...new Set(strings(item.facts))].filter(fact => fact !== title && !narrative.includes(fact));
  const body = [narrative === title ? "" : narrative, ...facts].filter(Boolean).join("\n");
  const hasSession = sessionId && !(layer === "memory" && sessionId === "memory");
  return {
    title, body, files: strings(item.files),
    label: text(item.memoryType, item.type, layer, "Observation").replaceAll("_", " "),
    time: time(item.timestamp ?? item.createdAt), layer,
    source: obsId ? { obsId, ...(hasSession && { sessionId }) } : undefined,
    anchor: row.relativePosition === 0,
    clipped: row.content_truncated === true,
    expandable: (!row.observation && !narrative) || row.content_truncated === true,
  };
}

export function session(raw: unknown): Entry {
  const row = fields(raw);
  const summary = fields(row.summary);
  const sessionId = text(row.id);
  const decisions = strings(summary.keyDecisions);
  const count = typeof row.observationCount === "number"
    ? `${row.observationCount} observation${row.observationCount === 1 ? "" : "s"}` : "";
  return {
    title: text(row.title, summary.title, row.fallbackTitle, row.firstPrompt, row.project, sessionId),
    body: [text(summary.narrative, row.summary), ...decisions].filter(Boolean).join("\n"),
    label: [text(row.project), text(row.status), count].filter(Boolean).join(" · ") || "Session",
    files: strings(summary.filesModified), time: time(row.startedAt),
    source: sessionId ? { sessionId } : undefined,
  };
}

function lesson(raw: unknown): Entry {
  const row = fields(raw);
  const lessonId = text(row.lessonId);
  return {
    title: text(row.content), body: "", label: "Lesson", files: [], time: time(row.createdAt),
    source: lessonId ? { lessonId } : undefined,
  };
}

function citation(raw: unknown): Entry {
  // Evidence tuples alternate UTF-16 offsets and verbatim quotes after the source.
  const [ref, ...spans] = Array.isArray(raw) ? raw : [];
  const source = fields(ref);
  const entry = result({ ...source, obsId: text(ref, source.obsId), layer: typeof ref === "string" ? "memory" : "observation" });
  const quotes = strings(spans.filter((_, index) => index % 2 === 1));
  return { ...entry, label: "Evidence", title: quotes[0] ?? "", body: quotes.slice(1).join("\n…\n") };
}

export interface ToolReply { isError?: boolean; structuredContent?: unknown; content?: unknown }

export function unpack(reply: ToolReply, tool = ""): Fields {
  if (reply.isError && tool !== "memory_reflect") throw new Error("Tool failed");
  if (reply.structuredContent) return fields(reply.structuredContent);
  const block = Array.isArray(reply.content) && reply.content.find(item => item?.type === "text");
  const raw = text(block?.text);
  if (tool === "memory_file_history" || raw.startsWith("Team memory not enabled")) return { plainText: raw };
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? { items: parsed } : fields(parsed);
}

function localSearchWarning(data: Fields): string {
  return data.storage === "local" ? text(data.warning, "Only the local fallback store was checked.").trim() : "";
}

export function pageFor(data: Fields, input: Fields): Page {
  const historical = Array.isArray(data.sessions) || Array.isArray(data.entries);
  const query = text(input.query, input.anchor);
  let entries: Entry[];
  let heading = query || "Memory search";
  if (Array.isArray(data.sessions)) {
    entries = data.sessions.map(session);
    heading = "Recent sessions";
  } else if (Array.isArray(data.entries)) {
    entries = data.entries.map(result);
    heading = query || "Activity timeline";
  } else if (Array.isArray(data.evidence)) {
    entries = data.evidence.map(citation);
  } else if (Array.isArray(data.results)) {
    entries = data.results.map(result);
    if (Array.isArray(data.lessons)) entries.push(...data.lessons.map(lesson));
  } else {
    throw new Error("Unknown result format");
  }
  entries = entries.filter(item => item.title);
  const notices: string[] = [];
  if (data.error || data.reason === "invalid_date" || data.reason === "invalid_anchor") throw new Error("Invalid request");
  const warning = localSearchWarning(data);
  if (warning) {
    if (!entries.length && Array.isArray(data.results)) notices.push("No results returned.");
    notices.push(warning);
  }
  if (data.truncated) notices.push("Some results were shortened or omitted.");
  if (data.graph_skipped || data.graphSkipped) notices.push("Graph search was skipped.");
  if (data.nextCursor) notices.push("More sessions are available on the next page.");
  if (!entries.length && Array.isArray(data.evidence)) notices.push("No passages returned within the evidence budget.");

  let initial: View = "list";
  const canOrder = entries.filter(entry => entry.time !== undefined).length > 1;
  if (input.view === "compare" || input.view === "timeline" || input.view === "list") initial = input.view;
  else if (historical) initial = "timeline";
  else if (/\b(compare|versus|vs|difference between)\b/i.test(query)) initial = "compare";
  else if (/\b(history|timeline|over time|what changed|chronolog\w*)\b/i.test(query)) initial = "timeline";
  if (entries.length < 2 || (initial === "timeline" && !canOrder)) initial = "list";
  return { entries, heading, notice: notices.join(" "), initial };
}

export function expansion(entry: Entry, input: Fields) {
  if (!entry.expandable || !entry.source || !("obsId" in entry.source)) return;
  if (entry.layer !== "memory" && entry.layer !== "observation") return;
  // Smart search does not support recall's working-directory filter.
  if (input.cwd || (input.targetLayer && input.targetLayer !== "all" && input.targetLayer !== entry.layer)) return;
  const { obsId, sessionId } = entry.source;
  if (entry.layer === "observation" && !sessionId) return;
  return {
    name: "memory_smart_search",
    arguments: {
      expandIds: [entry.layer === "memory" ? obsId : { obsId, sessionId }],
      targetLayer: entry.layer,
      ...(typeof input.agentId === "string" && { agentId: input.agentId }),
      ...(typeof input.project === "string" && { project: input.project }),
    },
  };
}

export function filterEntries(entries: Entry[], filter: string): Entry[] {
  const term = filter.trim().toLowerCase();
  return entries.filter(item => !term ||
    [item.title, item.label, item.group ?? "", item.body, ...item.files, ...Object.values(item.source ?? {}), ...(item.excerpt ?? [])]
      .some(value => value.toLowerCase().includes(term)));
}

export function expandedEntry(entry: Entry, data: Fields): Entry | undefined {
  if (data.mode !== "expanded" || !Array.isArray(data.results) || data.results.length !== 1) return;
  const row = fields(data.results[0]);
  const observation = fields(row.observation);
  if (!row.obsId || observation.id !== row.obsId || (observation.sessionId && observation.sessionId !== row.sessionId)) return;
  const full = result(row);
  if (!entry.source || !("obsId" in entry.source) || !full.source || !("obsId" in full.source)) return;
  if (full.source.obsId !== entry.source.obsId || full.layer !== entry.layer || !full.title) return;
  if (entry.source.sessionId && full.source.sessionId !== entry.source.sessionId) return;
  // Expansion can replace a matching quote or label, e.g. "Evidence" becomes "Decision".
  const excerpt = [entry.title, entry.label, entry.body, ...entry.files];
  return { ...full, expandable: false, excerpt };
}

export function createExpander(page: Page) {
  const initial = page.notice;
  const warnings = new Map<Entry, string>();
  return (entry: Entry, data: Fields) => {
    const warning = localSearchWarning(data);
    if (warning && !initial.includes(warning)) warnings.set(entry, warning);
    else warnings.delete(entry);
    page.notice = [initial, ...new Set(warnings.values())].filter(Boolean).join(" ");
    return expandedEntry(entry, data);
  };
}
