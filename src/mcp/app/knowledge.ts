import { entry, fields, page, rows, strings, text, time, type Entry, type Fields, type Page, type Presenter } from "./results.js";

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function metrics(values: Fields) {
  return Object.entries(values).flatMap(([label, value]) => count(value) ? [{ label, value }] : []);
}

function list(label: string, values: unknown) {
  const items = strings(values);
  return items.length ? `${label}: ${items.join(", ")}` : "";
}

function view(heading: string, noun: string, describe: (data: Fields, input: Fields) => Partial<Page>): Presenter {
  return (data, input) => {
    if (data.error || data.success === false || data.isError || "plainText" in data || !Object.keys(data).length) {
      let notice = "No result was confirmed. See the tool response.";
      if (text(data.error).startsWith("image embeddings disabled")) notice = "Image embeddings are disabled.";
      if (text(data.plainText).startsWith("Team memory not enabled")) notice = "Team memory is not enabled.";
      if (data.error === "sessionId is required for observations") notice = "Sharing an observation requires its session ID.";
      if (data.error === "lesson not found") notice = "Lesson not found.";
      if (data.error === "Item not found") notice = "Item not found.";
      if (data.oversized) notice = "The response was too large. Reduce the limit or filter by project.";
      return page(heading, [], { noun, notice });
    }
    const { entries = [], ...options } = describe(data, input);
    const result = page(heading, entries, { noun, ...options });
    if (!result.entries.length && !result.notice) result.notice = `No ${noun}s returned.`;
    return result;
  };
}

function frequencies(values: unknown, describe: (row: Fields) => Entry) {
  const items = rows(values);
  const max = items.reduce((n, row) => count(row.frequency) ? Math.max(n, row.frequency) : n, 1);
  return items.map(row => {
    const item = describe(row);
    if (count(row.frequency)) {
      item.label += ` · ${row.frequency}×`;
      item.meter = { value: row.frequency, max };
    }
    return item;
  });
}

function profile(data: Fields) {
  const p = fields(data.profile);
  if (!Object.keys(p).length) return { notice: data.reason === "no_sessions" ? "No sessions for this project." : "No profile returned." };
  const notes = (group: string, values: unknown) => strings(values).map(title => entry(title, group, { group }));
  return {
    heading: ["Project profile", text(p.project)].filter(Boolean).join(" · "),
    metrics: metrics({ Sessions: p.sessionCount, "Recent observations": p.totalObservations }),
    notice: data.cached ? "Showing a cached profile." : "",
    entries: [
      ...frequencies(p.topConcepts, row => entry(text(row.concept), "Concept", { group: "Concepts" })),
      ...frequencies(p.topFiles, row => entry(text(row.file), "File", { group: "Files" })),
      ...notes("Conventions", p.conventions),
      ...notes("Common errors", p.commonErrors),
      ...notes("Recent activity", p.recentActivity),
    ],
  };
}

function patterns(data: Fields) {
  if (data.preview === true) return {
    heading: "Project lesson review",
    notice: data.truncated ? "Partial preview. No changes applied." : "Preview only. No changes applied.",
    metrics: metrics({ "Sessions scanned": data.sessionsProcessed, Observations: data.observationsScanned }),
    entries: frequencies(data.patterns, row => entry(text(row.description), text(row.proposal), {
      group: text(row.proposal), body: [text(row.check), list("Evidence", row.sourceIds)].filter(Boolean).join("\n"),
    })),
  };
  // The scan can exhaust its budget before recording the remaining sessions as skipped.
  const skipped = count(data.sessionsInScope) && count(data.sessionsProcessed)
    ? data.sessionsInScope - data.sessionsProcessed : strings(data.sessionsSkipped).length;
  return {
    metrics: metrics({ "In scope": data.sessionsInScope, "Sessions scanned": data.sessionsProcessed, Observations: data.observationsScanned }),
    notice: skipped > 0 ? `Sessions skipped due to the scan limit: ${skipped}.` : "",
    entries: frequencies(data.patterns ?? data.items, row => {
      const group = row.type === "co_change" ? "Co-change" : row.type === "error_repeat" ? "Recurring error" : "Workflow";
      return entry(text(row.description), group, {
        group, files: strings(row.files), body: Array.isArray(row.sessions) ? `Sessions: ${strings(row.sessions).length}` : "",
      });
    }),
  };
}

function facet(row: Fields) {
  const target = text(row.targetId);
  const group = text(row.targetType, "Target");
  const tags = strings(row.matchedFacets);
  if (text(row.dimension) && text(row.value)) tags.push(`${row.dimension}:${row.value}`);
  const item = entry(target, group, { group, body: tags.join("\n"), time: time(row.createdAt) });
  if (group === "memory" && /^(lsn|lesson)_\S+$/.test(target)) item.source = { lessonId: target };
  if ((group === "memory" && /^mem_\S+$/.test(target)) || (group === "observation" && /^obs_\S+$/.test(target))) {
    item.source = { obsId: target };
  }
  return item;
}

function learning(row: Fields, kind: "Lesson" | "Insight") {
  const title = text(row.title, row.content);
  const group = kind === "Lesson" ? text(row.source, kind) : text(row.project, kind);
  const label = [group, kind === "Lesson" && text(row.project)];
  const confidence = row.confidence;
  const meter = finite(confidence) && confidence >= 0 && confidence <= 1 ? { value: confidence, max: 1 } : undefined;
  if (meter) label.push(`${Math.round(meter.value * 100)}% confidence`);
  const lessonId = kind === "Lesson" && text(row.id);
  const body = [
    title === row.content ? "" : text(row.content), text(row.context),
    list("Tags", [...new Set([...strings(row.tags), ...strings(row.sourceConceptCluster)])]),
    count(row.reinforcements) && `Reinforcements: ${row.reinforcements}`,
    text(row.lastReinforcedAt) && `Last reinforced: ${row.lastReinforcedAt}`,
    finite(row.score) && `Recall score: ${row.score}`,
    list("Sources", row.sourceIds), list("Facts", row.sourceMemoryIds),
    list("Lessons", row.sourceLessonIds), list("Crystals", row.sourceCrystalIds),
  ].filter(Boolean).join("\n");
  return entry(title, label.filter(Boolean).join(" · "), {
    group, body, meter, time: time(row.createdAt), source: lessonId ? { lessonId } : undefined,
  });
}

function active(values: unknown, kind: "Lesson" | "Insight") {
  return rows(values).filter(row => !row.deleted).map(row => learning(row, kind));
}

const reflection: Presenter = data => {
  if (data.error || !count(data.newInsights)) {
    return page("Reflection", [], { notice: "No reflection summary returned. See the tool response." });
  }
  const graph = fields(data.graph);
  const counts = metrics({
    Processed: data.clustersProcessed, Skipped: data.clustersSkipped, Unchanged: data.clustersUnchanged,
    Busy: data.clustersBusy, Deferred: data.clustersDeferred, Failed: data.failedClusters,
  });
  const notice = [
    (data.success === false || data.isError || data.failedClusters) && "Some clusters failed.",
    data.outOfTime && "The time limit was reached.",
    graph.truncated && "Graph coverage was incomplete.",
    data.clusterStrategy === "jaccard" && "Used concept overlap because no graph clusters were available.",
  ].filter(Boolean).join(" ");
  return page("Reflection", [
    entry(text(data.clusterStrategy, "Concept clusters"), "Clustering method", {
      body: counts.map(({ label, value }) => `${label}: ${value}`).join("\n"),
    }),
    entry(text(graph.status), "Graph status", {
      body: metrics({ Nodes: graph.nodes, Edges: graph.edges }).map(({ label, value }) => `${label}: ${value}`).join(" · "),
    }),
  ], {
    noun: "detail", notice,
    metrics: metrics({ "New insights": data.newInsights, Reinforced: data.reinforced, Rejected: data.rejectedInsights }),
  });
};

function caption(...values: unknown[]) {
  const description = text(...values);
  return /\b(?:data:image\/|blob:)|^\s*data:|^[a-z0-9+/]{256,}={0,2}$/i.test(description) ? "" : description;
}

function image(row: Fields, index: number) {
  const ref = text(row.imageRef);
  const file = !/^\s*(data|blob):/i.test(ref) && ref.match(/(?:^|[\\/])([^\\/]{1,128}\.(?:png|jpe?g|webp|gif))$/i)?.[1];
  const description = caption(row.imageDescription, row.description);
  const title = text(description, file, `Image ${index + 1}`);
  const obsId = text(row.observationId);
  const sessionId = text(row.sessionId);
  const score = finite(row.score) ? ` · similarity ${row.score.toFixed(3)}` : "";
  return entry(title, `Rank ${index + 1}${score}`, {
    files: file && description ? [file] : [], time: time(row.updatedAt),
    source: obsId ? { obsId, ...(sessionId && { sessionId }) } : undefined,
  });
}

function shared(row: Fields) {
  const record = fields(row.content);
  const content = caption(record.narrative, record.content, record.imageDescription, record.description, row.content);
  const title = caption(record.title) || content;
  const group = text(row.type, "Shared item");
  const label = [group, text(row.sharedBy), text(row.project, record.project)].filter(Boolean).join(" · ");
  return entry(title, label, {
    group, time: time(row.sharedAt), files: strings(record.files),
    body: [...new Set([content, ...strings(record.facts), list("Concepts", record.concepts)])]
      .filter(line => line && line !== title).join("\n"),
  });
}

function save(data: Fields) {
  if (data.storage === "local") {
    if (!text(data.saved)) return { notice: "Local save not confirmed." };
    return {
      heading: "Saved locally", entries: [entry(text(data.saved), "Local fallback")],
      notice: text(data.warning, "The server did not confirm this save."),
    };
  }
  const memory = fields(data.memory);
  const obsId = text(memory.id);
  if (data.success !== true || !obsId) return { notice: "Memory save not confirmed." };
  const similar = fields(data.similarTo);
  const similarity = finite(similar.similarity) ? ` (${Math.round(similar.similarity * 100)}%)` : "";
  const title = text(memory.title, memory.content, obsId);
  const body = [
    title !== memory.content && text(memory.content), list("Concepts", memory.concepts),
    list("Observations", memory.sourceObservationIds), list("Supersedes", memory.supersedes),
    text(memory.forgetAfter) && `Expires: ${memory.forgetAfter}`,
    text(similar.title, similar.id) && `Similar memory${similarity}: ${text(similar.title, similar.id)}`,
  ].filter(Boolean).join("\n");
  const label = [text(memory.type, "Memory"), text(memory.project), finite(memory.version) && `v${memory.version}`].filter(Boolean).join(" · ");
  return {
    heading: "Memory saved",
    entries: [entry(title, label, { body, files: strings(memory.files), time: time(memory.createdAt), source: { obsId } })],
  };
}

export const knowledge = {
  memory_profile: view("Project profile", "item", profile),
  memory_patterns: view("Recurring patterns", "pattern", patterns),
  memory_facet_query: view("Tagged records", "target", data => ({ entries: rows(data.results ?? data.items).map(facet) })),
  memory_facet_tag: view("Facet tag", "target", data => {
    const item = facet(fields(data.facet));
    if (data.success !== true || !item.title || !item.body) return { notice: "Tag not confirmed." };
    return { heading: data.skipped ? "Already tagged" : "Tag added", entries: [item] };
  }),
  memory_lesson_recall: view("Lessons", "lesson", (data, input) => ({
    heading: text(input.query, "Lessons"), entries: active(data.lessons ?? data.items, "Lesson"),
  })),
  memory_lesson_save: view("Lesson", "lesson", data => {
    const row = fields(data.lesson);
    if (data.deleted === true || row.deleted === true) return { notice: "This lesson remains deleted." };
    const action = text(data.action);
    if (data.success !== true || !text(row.id) || !text(row.content) || !["created", "updated", "strengthened", "unchanged"].includes(action)) {
      return { notice: "Lesson save not confirmed." };
    }
    const item = learning(row, "Lesson");
    item.time = time(row.updatedAt) ?? item.time;
    return { heading: `Lesson ${action}`, entries: [item] };
  }),
  memory_lesson_delete: view("Lesson deletion", "lesson", data => {
    const row = fields(data.lesson);
    if (data.success !== true || row.deleted !== true || !text(row.id)) return { notice: "Lesson deletion not confirmed." };
    return { heading: "Lesson deleted", entries: [entry(text(row.id), "Soft deletion", { time: time(row.updatedAt) })] };
  }),
  memory_insight_list: view("Insights", "insight", data => ({ entries: active(data.insights ?? data.items, "Insight") })),
  memory_reflect: reflection,
  memory_vision_search: view("Image search", "image", (data, input) => ({
    heading: caption(input.queryText) || "Image search",
    entries: rows(data.results ?? data.items).map(image), metrics: metrics({ "Images searched": data.total }),
  })),
  memory_team_feed: view("Team feed", "item", data => {
    const entries = rows(data.items).filter(item => item.visibility === "shared").map(shared);
    return {
      entries, metrics: metrics({ "Shared items": data.total }),
      initial: entries.filter(item => item.time !== undefined).length > 1 ? "timeline" : "list",
    };
  }),
  memory_team_share: view("Team sharing", "item", data => {
    const row = fields(data.sharedItem);
    const item = shared(row);
    if (data.success !== true || row.visibility !== "shared" || !item.title) return { notice: "Team sharing not confirmed." };
    return { heading: "Shared with team", entries: [item] };
  }),
  memory_save: view("Save memory", "record", save),
} satisfies Record<string, Presenter>;
