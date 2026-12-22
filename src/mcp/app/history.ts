import { stripImportData } from "../../functions/privacy.js";
import { entry, fields, page, rows, session, strings, text, time, type Entry, type Fields, type Presenter } from "./results.js";

function commit(row: Fields): Entry {
  const sha = text(row.sha, row.shortSha);
  const branch = text(row.branch);
  const [subject, ...body] = stripImportData(text(row.message)).split("\n");
  const sessions = strings(row.sessionIds);
  return entry(subject || sha, [sha.slice(0, 10), branch].filter(Boolean).join(" · "), {
    group: branch, files: strings(row.files), time: time(row.authoredAt ?? row.linkedAt),
    body: [text(row.author), body.join("\n").trim(), sessions.length && `Sessions: ${sessions.join(", ")}`].filter(Boolean).join("\n"),
  });
}

function commits(data: Fields) {
  const entries = rows(data.commits).map(commit);
  return page("Commit history", entries, {
    noun: "commit", initial: entries.filter(item => item.time !== undefined).length > 1 ? "timeline" : "list",
    metrics: [
      { label: "Branches", value: new Set(entries.map(item => item.group).filter(Boolean)).size },
      { label: "Distinct files", value: new Set(entries.flatMap(item => item.files)).size },
    ],
  });
}

function lookup(data: Fields) {
  const link = fields(data.commit);
  if (!text(link.sha)) return page("Commit lookup", [], { notice: "No matching commit returned." });
  const sessions = rows(data.sessions).map(session);
  return page(`Commit ${text(link.shortSha, link.sha).slice(0, 12)}`, [commit(link), ...sessions], {
    noun: "record", metrics: [{ label: "Linked sessions", value: sessions.length }],
  });
}

function fileHistory(data: Fields) {
  // This tool returns the original line-oriented context, not the internal FileHistory objects.
  const context = text(data.plainText);
  const entries: Entry[] = [];
  let file = "";
  for (const line of context.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      file = line.slice(3);
      continue;
    }
    if (!file || line === "</agentmemory-file-context>") continue;
    const match = /^- \[([^\]]+)\] (.*)$/.exec(line);
    if (match) {
      const [title, ...detail] = match[2].split(": ");
      entries.push(entry(title || file, match[1].replaceAll("_", " "), {
        group: file, files: [file], body: detail.join(": "),
      }));
    } else if (entries.length) {
      entries[entries.length - 1].body += `\n${line}`;
    }
  }
  return page("File history", entries, { noun: "observation", notice: entries.length ? "" : "No history returned." });
}

function slot(row: Fields): Entry {
  const size = typeof row.content === "string" ? row.content.length : 0;
  const limit = typeof row.sizeLimit === "number" && row.sizeLimit > 0 ? row.sizeLimit : undefined;
  const scope = text(row.scope);
  return entry(text(row.label), [scope, row.pinned && "Pinned", row.readOnly && "Read only",
    limit && `${size} / ${limit} characters`].filter(Boolean).join(" · ") || "Slot", {
    group: scope, time: time(row.updatedAt), meter: limit ? { value: size, max: limit } : undefined,
    body: [text(row.description), stripImportData(text(row.content))].filter(Boolean).join("\n\n"),
  });
}

function slots(heading: string): Presenter {
  return (data, input) => {
    if (data.success !== true || data.error) {
      const reason = text(data.error);
      const notice = reason.includes("sizeLimit") ? "The change exceeded the slot’s character limit."
        : reason === "slot is read-only" ? "This slot is read-only." : "Slot unavailable. See the tool response.";
      return page("Memory slots", [], { notice });
    }
    if (Array.isArray(data.slots)) {
      const items = rows(data.slots);
      return page(heading, items.map(slot), {
        noun: "slot", metrics: [
          { label: "Pinned", value: items.filter(row => row.pinned).length },
          { label: "Read only", value: items.filter(row => row.readOnly).length },
        ],
      });
    }
    if (heading === "Slot deleted") return page(heading, [entry(text(input.label, "Slot"), "Deleted")], { noun: "slot" });
    const item = slot(fields(data.slot));
    if (!item.title) return page("Memory slots", [], { notice: "No slot returned." });
    return page(heading, [item], { noun: "slot" });
  };
}

export const history = {
  memory_commits: commits,
  memory_commit_lookup: lookup,
  memory_file_history: fileHistory,
  memory_slot_list: slots("Memory slots"),
  memory_slot_get: slots("Memory slot"),
  memory_slot_create: slots("Slot created"),
  memory_slot_append: slots("Added to slot"),
  memory_slot_replace: slots("Slot replaced"),
  memory_slot_delete: slots("Slot deleted"),
} satisfies Record<string, Presenter>;
