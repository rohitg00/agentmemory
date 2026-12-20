import { filterImportText, object, parseJson, parseJsonLines, restrictedMetadata, type Row } from "./import-input.js";

export const recordSources = ["json", "jsonl", "csv", "agentmemory"] as const;

const collections = ["memories", "results", "documents", "facts", "edges", "items", "records", "blocks", "passages", "entities", "data"];
const blockLabels = new Set(["human", "user", "memory", "memories", "project", "facts", "preferences"]);
const fields = ["memory", "fact", "content", "text", "summary", "pagecontent", "document"];
const recordTypes = new Set([
  "memory", "fact", "pattern", "preference", "architecture", "bug", "workflow", "observation",
  "document", "note", "block", "passage", "text", "summary", "semantic", "episodic", "procedural", "entity",
  "text/plain", "text/markdown", "markdown", "list", "export", "profile",
]);

function key(name: string): string {
  return name.trim().toLowerCase().replace(/[ _-]/g, "");
}

function malformed(): never {
  throw new Error("Invalid memory record. Expected a string or a memory, fact, content, text or summary field.");
}

function normalize(row: Row): Row {
  const normalized: Row = Object.create(null);
  for (const [name, value] of Object.entries(row)) {
    const field = key(name);
    if (Object.hasOwn(normalized, field)) malformed();
    normalized[field] = value;
  }
  return normalized;
}

function marker(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "object") malformed();
  return String(value).trim().toLowerCase();
}

const excluded = new Set([
  "delete", "deleted", "archive", "archived", "forgotten", "invalid", "invalidated", "superseded", "expired",
  "inactive", "private", "restricted", "sensitive", "outdated", "removed", "hidden",
]);

function skip(row: Row, metadata = false): boolean {
  const populated = (name: string) => row[name] != null && row[name] !== "";
  if (["role", "sender", "speaker", "author", "tool", "toolcalls", "toolcallid", "toolinput", "tooloutput",
    "prompt", "message", "messages", "action", "arguments", "input", "output", "response", "reasoning"].some(populated)) return true;
  if (populated("type") && !recordTypes.has(marker(row.type))) {
    if (!metadata || /assistant|system|tool|prompt|message|conversation|action/.test(marker(row.type))) return true;
  }
  if (populated("event") && !["add", "create", "update", "upsert"].includes(marker(row.event))) return true;
  if (excluded.has(marker(row.status)) || excluded.has(marker(row.visibility))) return true;
  for (const flag of ["islatest", "isactive", "isvalid", "visible", "isvisible"]) {
    if (populated(flag) && !["true", "1", "yes"].includes(marker(row[flag]))) return true;
  }
  for (const flag of excluded) {
    for (const name of [flag, "is" + flag]) {
      if (populated(name) && !["false", "0", "no"].includes(marker(row[name]))) return true;
    }
  }
  // Text imports cannot preserve a deadline. Never turn temporary records into permanent ones.
  return ["deletedat", "archivedat", "forgottenat", "invalidat", "invalidatedat", "expiredat",
    "expiresat", "expireson", "expirationdate", "forgetafter", "supersededby", "ttl", "ttlseconds", "ttldays"].some(populated);
}

function omitted(row: Row): boolean {
  return skip(row) || restrictedMetadata(row, meta => skip(normalize(meta), true));
}

function* csvRows(input: string): Generator<Row> {
  let headers: string[] | undefined;
  let i = 0;
  while (i < input.length) {
    const cells: string[] = [];
    const start = i;
    do {
      if (cells.length >= 256) throw new Error("CSV supports at most 256 columns.");
      if (input[i] === '"') {
        const from = ++i;
        for (;;) {
          i = input.indexOf('"', i);
          if (i < 0) throw new Error("Unclosed quoted CSV field.");
          if (input[++i] !== '"') break;
          i++;
        }
        cells.push(input.slice(from, i - 1).replaceAll('""', '"'));
      } else {
        const from = i;
        while (i < input.length && !',\r\n"'.includes(input[i])) i++;
        cells.push(input.slice(from, i));
      }
      if (input[i] !== ",") break;
      i++;
    } while (true);
    if (i < input.length && input[i] !== "\n" && input[i] !== "\r") throw new Error("Invalid CSV quoting.");
    const blank = i === start;
    if (input[i] === "\r") i++;
    if (input[i] === "\n") i++;
    if (blank) continue;
    if (!headers) {
      headers = cells.map(key);
      if (headers.includes("") || new Set(headers).size !== headers.length ||
        (!headers.some(name => fields.includes(name)) && !(headers.includes("label") && headers.includes("value")))) {
        throw new Error("Expected unique CSV headers including a memory text column.");
      }
      continue;
    }
    if (cells.length !== headers.length) throw new Error("CSV row width does not match the header.");
    yield Object.fromEntries(headers.map((name, column) => [name, cells[column]]));
  }
  if (!headers) throw new Error("Expected a CSV header.");
}

function records(source: string, input: string): Iterable<unknown> {
  if (source === "csv") return csvRows(input);
  if (source === "jsonl") return parseJsonLines(input);
  if (source !== "json" && source !== "agentmemory") throw new Error("Unknown memory export format.");
  const root = parseJson(input);
  if (source === "agentmemory") {
    if (!object(root) || typeof root.version !== "string" || !/^\d+\.\d+\.\d+$/.test(root.version) || !Array.isArray(root.memories)) {
      throw new Error("Expected a versioned AgentMemory export with a memories array.");
    }
    return omitted(normalize(root)) ? [] : root.memories;
  }
  if (Array.isArray(root)) return root;
  if (!object(root)) malformed();
  const row = normalize(root);
  if (fields.some(field => typeof row[field] === "string" && field !== "summary")) return [root];
  for (const envelope of [root, root.data, root.profile]) {
    if (!object(envelope)) continue;
    if (omitted(normalize(envelope))) return [];
    if (Array.isArray(envelope.static) && Array.isArray(envelope.dynamic)) {
      return [...envelope.static, ...envelope.dynamic];
    }
    for (const field of collections) {
      if (Array.isArray(envelope[field])) return envelope[field];
    }
  }
  return [root];
}

export function parseRecords(source: string, input: string): string[] {
  const out: string[] = [];
  let count = 0;
  for (const item of records(source, input)) {
    if (++count > 100_000 || out.length >= 100_000) throw new Error("Split exports larger than 100,000 records before importing.");
    if (typeof item === "string" && source !== "agentmemory") {
      out.push(item);
      continue;
    }
    if (!object(item)) malformed();
    const row = normalize(item);
    if (omitted(row)) continue;
    if (source === "agentmemory") {
      if (item.isLatest !== true || typeof item.content !== "string") malformed();
      out.push(item.content);
    } else if (row.type === "entity" || (row.entitytype !== undefined && row.observations !== undefined)) {
      const { name, observations } = row;
      if (typeof name !== "string" || !name.trim() || name.length > 256 || !Array.isArray(observations)) malformed();
      const entity = filterImportText(name);
      for (const observation of observations) {
        if (typeof observation !== "string") malformed();
        const text = filterImportText(observation);
        if (!entity || !text) continue;
        if (out.length >= 100_000) throw new Error("Split large observation exports before importing.");
        out.push(entity + ": " + text);
      }
    } else {
      // Select before redaction so a private value never reveals another column.
      let field = fields.find(name => {
        const value = row[name];
        return value != null && (typeof value !== "string" || value.trim() !== "");
      }) ?? fields.find(name => row[name] != null);
      if (!field && row.label != null) {
        if (!blockLabels.has(marker(row.label))) continue;
        field = "value";
      }
      if (!field) malformed();
      const text = row[field];
      if (typeof text !== "string") malformed();
      out.push(text);
    }
  }
  return out;
}
