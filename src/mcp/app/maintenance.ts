import { stripImportData } from "../../functions/privacy.js";
import { entry, fields, page, rows, strings, text, time, type Entry, type Fields, type Page, type Presenter } from "./results.js";

function display(...values: unknown[]) {
  return stripImportData(text(...values)).split(/\n\s*at\s+/, 1)[0].trim();
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function length(value: unknown) {
  return Array.isArray(value) ? value.length : undefined;
}

function buckets(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value)) return Object.values(fields(value));
}

function counts(values: Fields) {
  return Object.entries(values).flatMap(([label, value]) => count(value) ? [{ label, value }] : []);
}

function summary(values: Fields) {
  return counts(values).map(({ label, value }) => `${label}: ${value}`).join(" · ");
}

function meter(value: unknown, max: unknown) {
  if (count(value) && count(max) && max > 0 && value <= max) return { value, max };
}

// Error strings can contain provider responses, commands, paths and stack traces.
function failure(data: Fields): Partial<Page> {
  if (data.oversized === true) return {
    notice: "Export exceeds the size limit. Request fewer sessions or a smaller collection page.",
    metrics: counts({ Bytes: data.bytes, "Limit (bytes)": data.limitBytes }),
  };
  switch (data.error) {
    case "not found": return { notice: "Memory or observation not found." };
    case "peer not found": return { notice: "Mesh peer not found." };
    case "file not found": return { notice: "File not found." };
    case "Claude bridge not configured": return { notice: "Claude bridge is not configured." };
    case "compression validation failed": return {
      notice: "Compression validation failed. The file was not replaced.",
      metrics: counts({ "Validation errors": length(data.details) }),
    };
    default: return { notice: "The operation failed. See the tool response." };
  }
}

function view(heading: string, render: (data: Fields, input: Fields) => Partial<Page>): Presenter {
  return (data, input) => {
    // A failed batch deletion still returns per-record outcomes.
    const failed = data.success === false && data.skipped !== true && !count(data.deleted);
    if (failed || data.error || data.oversized === true) return page(heading, [], { noun: "result", ...failure(data) });
    const { entries = [], ...options } = render(data, input);
    const result = page(heading, entries, { noun: "result", ...options });
    if (result.entries.filter(item => item.time !== undefined).length >= 2) result.initial = "timeline";
    if (!result.notice && !result.entries.length && !result.metrics?.length) result.notice = "No details returned.";
    return result;
  };
}

function diagnose(data: Fields) {
  const stats = fields(data.summary);
  const entries = rows(data.checks).map(check => {
    const group = display(check.status, "Unknown");
    const label = [group, display(check.category), check.fixable === true && "Fixable"].filter(Boolean).join(" · ");
    return entry(display(check.message, check.name), label, { group, body: display(check.name) });
  });
  return {
    entries, noun: "check",
    metrics: counts({ Failed: stats.fail, Warnings: stats.warn, Passed: stats.pass, Fixable: stats.fixable }),
  };
}

function heal(data: Fields, input: Fields) {
  // The server counts proposed fixes as fixed and does not echo dryRun.
  const preview = input.dryRun === true || input.dryRun === "true" ||
    strings(data.details).some(line => line.startsWith("[dry-run]"));
  const fixed = preview ? "Would fix" : "Fixed";
  const total = count(data.fixed) && count(data.skipped) ? data.fixed + data.skipped : undefined;
  return {
    entries: total ? [entry(`${fixed} ${data.fixed} of ${total}`, "Repairs", { meter: meter(data.fixed, total) })] : [],
    metrics: counts({ [fixed]: data.fixed, Skipped: data.skipped }),
    notice: preview ? "Dry run. No changes applied." : "",
  };
}

function verify(data: Fields) {
  const entries: Entry[] = [];
  function add(row: Fields, group: string) {
    const title = display(row.title, row.project, row.id, row.observationId);
    if (!title) return;
    const raw = group === "Memory" ? row.strength : row.confidence;
    const max = group === "Memory" ? 10 : 1;
    const rated = typeof raw === "number" && raw >= 0 && raw <= max;
    // Match the viewer: workflows and working memory use normalized strengths.
    const score = rated && group === "Memory" ? Math.round((raw <= 1 ? raw * 10 : raw) * 10) / 10 : raw;
    const rating = rated && typeof score === "number" ? { value: score, max } : undefined;
    const label = [
      group, display(row.type, row.status), count(row.version) && `v${row.version}`,
      row.isLatest === false && "Earlier version",
      rating && (group === "Memory" ? `Strength ${rating.value}/10` : `Confidence ${Math.round(rating.value * 100)}%`),
    ].filter(Boolean).join(" · ");
    const refs = [display(row.id, row.observationId), display(row.sessionProject), display(row.sessionId)];
    entries.push(entry(title, label, {
      group, time: time(row.timestamp ?? row.createdAt ?? row.startedAt),
      body: refs.filter(v => v && v !== title).join(" · "),
      meter: rating,
    }));
  }
  add(fields(data.memory), "Memory");
  add(fields(data.observation), "Observation");
  add(fields(data.session), "Session");
  for (const citation of rows(data.citations)) add(citation, "Citation");
  return { entries, noun: "record", metrics: counts({ Citations: data.citationCount ?? length(data.citations) }) };
}

function audit(data: Fields) {
  const entries = rows(data.entries ?? data.items).map(row => {
    const group = display(row.operation, "Audit");
    return entry(display(row.functionId, row.operation), group.replaceAll("_", " "), {
      group, time: time(row.timestamp), body: summary({ Targets: length(row.targetIds) }),
    });
  });
  return { entries, noun: "event", notice: data.legacyFrozen === true ? "Frozen legacy audit records are not included." : "" };
}

const collections = [
  "sessions", "observations", "profiles", "memories", "summaries", "semanticMemories", "proceduralMemories",
  "lessons", "insights", "crystals", "graphNodes", "graphEdges", "actions", "actionEdges", "sentinels",
  "sketches", "facets", "routines", "signals", "checkpoints", "accessLogs",
];

function inventory(values: Fields, totals: Fields = {}) {
  const items = counts(values);
  const largest = Math.max(0, ...items.map(item => item.value));
  return items.map(({ label, value }) => {
    const total = totals[label];
    const title = label.replace(/[A-Z]/g, c => ` ${c.toLowerCase()}`);
    return entry(title[0].toUpperCase() + title.slice(1), count(total) ? `${value} of ${total}` : String(value), {
      meter: meter(value, total ?? largest),
    });
  });
}

function exportInventory(data: Fields) {
  const sessions = fields(data.pagination);
  const paging = fields(data.collectionPagination);
  const localFallback = typeof data.version === "string" && Array.isArray(data.memories) && Array.isArray(data.sessions)
    && !Object.hasOwn(data, "exportedAt") && !Object.hasOwn(data, "observations");
  const selected = Array.isArray(paging.collections) ? new Set(strings(paging.collections)) : undefined;
  const values: Fields = {};
  for (const key of collections) {
    const scope = key === "profiles" || key === "observations" ? "sessions" : key;
    if (selected && !selected.has(scope)) continue;
    if (key === "observations") {
      const observations = buckets(data.observations);
      if (observations?.every(Array.isArray)) values[key] = observations.reduce((sum, bucket) => sum + bucket.length, 0);
    } else values[key] = length(data[key]);
  }
  const items = counts(values);
  return {
    entries: inventory(values, { ...fields(paging.totals), sessions: sessions.total }), noun: "collection",
    metrics: items.length ? [{ label: "Records returned", value: items.reduce((sum, item) => sum + item.value, 0) }] : [],
    notice: localFallback
      ? "This export only includes records from the local fallback store. The AgentMemory server was unavailable."
      : sessions.hasMore === true || paging.hasMore === true ? "More export pages are available." : "",
  };
}

function snapshot(data: Fields) {
  if (data.message === "Snapshot already in progress" || data.message === "No changes to snapshot") {
    return { notice: data.message };
  }
  const snap = fields(data.snapshot);
  const stats = fields(snap.stats);
  const hash = text(snap.commitHash);
  const id = /^[a-f0-9]{7,64}$/i.test(hash) ? hash.slice(0, 12) : display(snap.id);
  return {
    entries: id ? [entry(id, "Snapshot", { time: time(snap.createdAt) })] : [],
    metrics: counts({
      Sessions: stats.sessions, Observations: stats.observations, Memories: stats.memories, "Graph nodes": stats.graphNodes,
    }),
  };
}

function compress(data: Fields) {
  if (data.skipped === true) return { notice: data.reason === "file is empty" ? "Skipped an empty file." : "Compression skipped." };
  const { originalChars: before, compressedChars: after } = data;
  const entries: Entry[] = [];
  if (count(before) && count(after)) {
    const change = after - before;
    const unit = Math.abs(change) === 1 ? "character" : "characters";
    const title = change === 0 ? "Length unchanged" : `${Math.abs(change)} ${unit} ${change > 0 ? "added" : "removed"}`;
    entries.push(entry(title, "File length", { meter: meter(after, before) }));
  }
  return { entries, metrics: counts({ "Original characters": before, "Final characters": after }) };
}

function consolidate(data: Fields) {
  if (data.skipped === true) {
    const disabled = text(data.reason).startsWith("Consolidation disabled");
    return { notice: disabled ? "Consolidation is disabled." : "Consolidation skipped." };
  }
  const result = fields(data.results);
  const entries: Entry[] = [];
  function tier(title: string, row: Fields, values: Fields) {
    let group = "Results";
    let body = summary(values);
    if (row.error || row.success === false || (count(row.failedClusters) && row.failedClusters > 0)) group = "Failed";
    else if (row.skipped === true) {
      group = "Skipped";
      const reason = text(row.reason);
      if (["fewer than 5 summaries", "no new or changed summaries", "fewer than 2 recurring patterns", "patterns changed during extraction"].includes(reason)) body = reason;
    } else if (row.applied === false) group = "Retry pending";
    else if (row.outOfTime === true) group = "Time limit";
    else if (row.cacheHit === true) group = "Cached";
    else if (row.success === true) group = "Completed";
    else if (!body) return;
    entries.push(entry(title, group, { group, body, meter: meter(row.written, row.scanned) }));
  }
  const semantic = fields(result.semantic);
  const reflect = fields(result.reflect);
  const procedural = fields(result.procedural);
  tier("Semantic", semantic, { "New facts": semantic.newFacts, Summaries: semantic.totalSummaries, Remaining: semantic.remaining });
  tier("Reflection", reflect, {
    "New insights": reflect.newInsights, Reinforced: reflect.reinforced, "Clusters processed": reflect.clustersProcessed,
    Deferred: reflect.clustersDeferred, Failed: reflect.failedClusters,
  });
  tier("Procedural", procedural, { "New procedures": procedural.newProcedures, Patterns: procedural.patternsAnalyzed });
  for (const key of ["semantic", "procedural"]) {
    const decay = fields(fields(result.decay)[key]);
    tier(`Decay · ${key}`, decay, { Scanned: decay.scanned, Written: decay.written });
  }
  tier("Obsidian export", fields(result.obsidianExport), {});
  return { entries, noun: "stage", notice: entries.some(item => item.group === "Failed") ? "Some stages failed." : "" };
}

function bridge(data: Fields) {
  if (data.parsed === false) return { notice: "No memory file found." };
  if (typeof data.changed === "boolean") return {
    entries: [entry(data.changed ? "Memory file written" : "Memory file unchanged", "Write")],
    metrics: counts({ Lines: data.lines }),
  };
  if (data.success !== true || typeof data.content !== "string") return {};
  return {
    entries: [entry("Memory file read", "Read")],
    metrics: counts({ Characters: data.content.length, Sections: buckets(data.sections)?.length }),
  };
}

function deletion(data: Fields) {
  const requested = data.total ?? data.requested;
  const failed = data.failed ?? length(data.failures);
  const entries = rows(data.failures).map(row => entry(display(row.id), "Failed", { group: "Failed" }));
  entries.push(...strings(data.notFound).map(id => entry(display(id), "Not found", { group: "Not found" })));
  if (count(data.deleted)) entries.push(entry(`${data.deleted} deleted`, "Deletion", { group: "Deleted", meter: meter(data.deleted, requested) }));
  return {
    entries, metrics: counts({ Requested: requested, Deleted: data.deleted, Failed: failed, "Not found": length(data.notFound) }),
    notice: [
      (data.success === false || (count(failed) && failed > 0)) && "Some deletions failed.",
      data.storage === "local" && "Local fallback only. The server did not confirm deletion.",
    ].filter(Boolean).join(" "),
  };
}

function mesh(data: Fields) {
  const entries = rows(data.results).map(peer => {
    const errors = length(peer.errors);
    const group = errors ? "Errors" : "Transfers";
    return entry(display(peer.peerName, peer.peerId), group, {
      group, body: summary({ Pushed: peer.pushed, Pulled: peer.pulled, Errors: errors }),
    });
  });
  return { entries, noun: "peer", notice: entries.some(item => item.group === "Errors") ? "Some peers reported sync errors." : "" };
}

function obsidian(data: Fields) {
  const { memories, lessons, crystals, sessions, principles } = fields(data.exported);
  const errors = length(data.errors);
  return {
    entries: inventory({ memories, lessons, crystals, sessions, principles }), noun: "collection",
    metrics: counts({ Preserved: data.preserved, Errors: errors }), notice: errors ? "Some notes could not be exported." : "",
  };
}

function crystallize(data: Fields) {
  const crystal = fields(data.crystal);
  const entries = [
    entry(display(crystal.narrative, crystal.id), "Crystal", {
      group: "Summary", files: strings(crystal.filesAffected).map(stripImportData), time: time(crystal.createdAt),
    }),
    ...strings(crystal.keyOutcomes).map(title => entry(display(title), "Outcome", { group: "Outcome" })),
    ...strings(crystal.lessons).map(title => entry(display(title), "Lesson", { group: "Lesson" })),
  ];
  return { entries, metrics: counts({ Actions: length(crystal.sourceActionIds), Files: length(crystal.filesAffected) }) };
}

export const maintenance = {
  memory_diagnose: view("Diagnostics", diagnose),
  memory_heal: view("Repairs", heal),
  memory_verify: view("Verification", verify),
  memory_audit: view("Audit history", audit),
  memory_export: view("Export inventory", exportInventory),
  memory_snapshot_create: view("Snapshot", snapshot),
  memory_compress_file: view("File compression", compress),
  memory_consolidate: view("Consolidation", consolidate),
  memory_claude_bridge_sync: view("Claude bridge", bridge),
  memory_governance_delete: view("Memory deletion", deletion),
  memory_mesh_sync: view("Mesh sync", mesh),
  memory_obsidian_export: view("Obsidian export", obsidian),
  memory_crystallize: view("Action digest", crystallize),
} satisfies Record<string, Presenter>;
