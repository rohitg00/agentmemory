import { entry, fields, page, rows, strings, text, time, type Fields, type Page, type Presenter } from "./results.js";

function graph(data: Fields, input: Fields): Page {
  if (input.sourceKind || (data.partial === true && data.sourceCursor !== undefined) || Array.isArray(data.sourceIds) || Array.isArray(data.sourceOwners)) {
    const entries = [
      ...strings(data.sourceIds).map(id => entry(id, "Observation")),
      ...rows(data.sourceOwners).map(owner => entry(text(owner.id), text(owner.kind))),
    ];
    return page("Graph evidence", entries, {
      initial: "list",
      notice: [text(data.warning) || (data.partial ? "Incomplete source lookup." : ""),
        data.sourceCursor ? "Continue with sourceCursor " + text(data.sourceCursor) : ""].filter(Boolean).join(" "),
    });
  }
  const ids = new Map<string, number>();
  const entries = rows(data.nodes).flatMap(node => {
    const id = text(node.id);
    if (!id || ids.has(id) || node.stale === true) return [];
    ids.set(id, ids.size);
    const group = text(node.type, "Entity");
    return [entry(text(node.name, id), group, {
      group, time: time(node.updatedAt ?? node.createdAt),
      body: [...strings(node.aliases), id].join(" · "),
    })];
  });
  const degree = entries.map(() => 0);
  const links = rows(data.edges).flatMap(edge => {
    const from = ids.get(text(edge.sourceNodeId));
    const to = ids.get(text(edge.targetNodeId));
    if (from === undefined || to === undefined || edge.stale === true || edge.isLatest === false) return [];
    degree[from]++;
    degree[to]++;
    return [{ from, to, relation: text(edge.type, "related to").replaceAll("_", " ") }];
  });
  const busiest = degree.reduce((best, value, i) => value > degree[best] ? i : best, 0);
  const focus = ids.get(text(input.startNodeId)) ?? busiest;
  const canMap = entries.length > 1 && links.length > 0;
  return page(text(input.query, "Knowledge graph"), entries, {
    noun: "node", initial: canMap ? "map" : "list", graph: canMap ? { focus, links } : undefined,
    metrics: [
      { label: "Connections on page", value: links.length },
      { label: "Node types", value: new Set(entries.map(item => item.group)).size },
    ],
    notice: text(data.warning) || (data.truncated ? "Only part of the graph was returned." : ""),
  });
}

function relations(data: Fields) {
  const entries = rows(data.results).map(row => {
    const memory = fields(row.memory);
    const obsId = text(memory.id);
    const title = text(memory.title, memory.content, obsId);
    const hop = typeof row.hop === "number" ? row.hop : undefined;
    const group = hop === undefined ? "Related" : `${hop} hop${hop === 1 ? "" : "s"}`;
    const score = row.confidence;
    const meter = typeof score === "number" && score >= 0 && score <= 1 ? { value: score, max: 1 } : undefined;
    const historical = memory.isLatest === false;
    const label = [group, historical && "Earlier version", text(memory.type), meter && `${Math.round(meter.value * 100)}% confidence`]
      .filter(Boolean).join(" · ");
    return entry(title, label, {
      group, meter, body: title === memory.content ? "" : text(memory.content), files: strings(memory.files),
      time: time(memory.updatedAt ?? memory.createdAt), source: obsId && !historical ? { obsId } : undefined,
    });
  });
  // The server returns hop counts but no connecting edges. Don't infer paths.
  return page("Related memories", entries, { noun: "memory" });
}

export const connections = { memory_graph_query: graph, memory_relations: relations } satisfies Record<string, Presenter>;
