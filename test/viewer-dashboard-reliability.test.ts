import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { GRAPH_BUILD_BUDGET_MS } from "../src/functions/graph.js";
import { upstreamTimeoutMs } from "../src/viewer/server.js";

const viewer = readFileSync("src/viewer/index.html", "utf-8");

function extractFunction(name: string): string {
  const start = viewer.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in viewer`);
  let depth = 0;
  for (let i = viewer.indexOf("{", start); i < viewer.length; i++) {
    if (viewer[i] === "{") depth++;
    if (viewer[i] === "}") {
      depth--;
      if (depth === 0) return viewer.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} is not balanced`);
}

function load<T>(name: string): T {
  return new Function(`${extractFunction(name)}\nreturn ${name};`)() as T;
}

function callbackBodies(marker: string): string[] {
  const bodies: string[] = [];
  let from = 0;
  for (;;) {
    const at = viewer.indexOf(marker, from);
    if (at < 0) return bodies;
    const open = viewer.indexOf("{", at);
    let depth = 0;
    for (let i = open; i < viewer.length; i++) {
      if (viewer[i] === "{") depth++;
      if (viewer[i] === "}") {
        depth--;
        if (depth === 0) {
          bodies.push(viewer.slice(at, i + 1));
          break;
        }
      }
    }
    from = at + marker.length;
  }
}

type Store = {
  entities: Record<string, Record<string, Record<string, unknown>>>;
  counts?: unknown;
  status?: string;
  health?: unknown;
  circuitBreaker?: unknown;
  functionMetrics?: unknown[];
  indexes?: unknown;
  lastHealthAt?: number;
  graph?: unknown;
  consolidation?: unknown;
};

function reducer() {
  const deps = ["sessionKey", "applyEntityEvent", "reduceLiveEvent"].map(extractFunction).join("\n");
  return new Function(
    `var ROW_EVENT_KINDS = ['lesson', 'action', 'crystal', 'semantic', 'procedural', 'audit'];\n${deps}\nreturn reduceLiveEvent;`,
  )() as (s: Store, type: string, data: Record<string, unknown>) => Record<string, unknown> | null;
}

function emptyStore(): Store {
  return {
    entities: { memory: {}, session: {}, lesson: {}, action: {}, crystal: {}, semantic: {}, procedural: {}, audit: {} },
  };
}

describe("viewer streams instead of polling", () => {
  it("has no polling or refetch loops left", () => {
    for (const name of [
      "startPolling",
      "POLL_INTERVAL_MS",
      "scheduleStaleRetry",
      "STALE_RETRY_MS",
      "scheduleDashboardReload",
      "refreshMemoryCount",
      "scheduleMemoriesReload",
      "TAB_FRESH_MS",
      "tabFetchedAt",
    ]) {
      expect(viewer, name).not.toContain(name);
    }
  });

  it("no interval timer touches the network", () => {
    const intervals = callbackBodies("setInterval(function");
    expect(intervals.length).toBeGreaterThan(0);
    for (const body of intervals) {
      expect(body).not.toMatch(/\bapi(Get|Post|Delete)?\(|\bfetch\(|\bload[A-Z]\w*\(|ensure\w+\(/);
    }
  });

  it("the ambient background renders on animation frames and pauses while the tab is hidden", () => {
    const dither = viewer.slice(viewer.indexOf("(function ditherField()"));
    expect(dither).toMatch(/requestAnimationFrame\(frame\)/);
    expect(dither).toMatch(/if \(document\.hidden\) return;/);
    expect(dither).not.toMatch(/setInterval/);
  });

  it("fetches the snapshot once per connection and replays events that arrived during a list load", () => {
    const resync = extractFunction("resyncAfterConnect");
    expect(resync).toMatch(/await loadSnapshot\(\);/);
    expect(resync).toMatch(/reloadKinds\.forEach\(resetLoadedKindForReload\);/);
    expect(extractFunction("loadSnapshot")).toMatch(/apiGet\('viewer\/snapshot'\)/);
    const ensure = extractFunction("ensureLoaded");
    expect(ensure).toMatch(/var seqAtStart = eventSeq;/);
    expect(ensure).toMatch(/replayEventsSince\(seqAtStart, kind\);/);
    expect(extractFunction("connectWs")).toMatch(/resyncAfterConnect\(firstConnect\);/);
    expect(viewer).toMatch(/LIVE_EVENTS_URL = REST \+ '\/agentmemory\/viewer\/events'/);
  });

  it("reconnects with capped exponential backoff and never falls back to polling", () => {
    const delay = load<(n: number) => number>("reconnectDelay");
    expect([1, 2, 3, 4, 5, 6, 7, 10].map(delay)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(extractFunction("scheduleReconnect")).toMatch(/wsReconnectTimer = setTimeout\(connectWs, delay\);/);
    expect(viewer).not.toMatch(/directFailed|DIRECT_FAILURE_THRESHOLD|new WebSocket/);
    expect(viewer).toMatch(/addEventListener\('visibilitychange'[\s\S]{0,300}reconnectNow\(\);/);
  });

  it("manual reconnect aborts the active SSE connection and starts a replacement", () => {
    const reconnect = extractFunction("reconnectNow");
    expect(reconnect).toMatch(/liveAbortController\.abort\(\);/);
    expect(reconnect).toMatch(/liveAbortController = null;/);
    expect(reconnect).toMatch(/connectWs\(\);/);
  });

  it("shows an explicit reconnecting and offline state and marks data stale", () => {
    const render = extractFunction("renderConnection");
    expect(render).toMatch(/'reconnecting'/);
    expect(render).toMatch(/'offline'/);
    expect(render).toMatch(/Showing data as of/);
    expect(extractFunction("setConnection")).toMatch(/classList\.toggle\('is-stale'/);
  });
});

describe("viewer live event reducer", () => {
  it("upserts, updates and removes memories from the full row in the event", () => {
    const reduce = reducer();
    const s = emptyStore();
    reduce(s, "memory.created", { memoryId: "mem_1", memory: { id: "mem_1", title: "a", isLatest: true } });
    expect(s.entities.memory.mem_1).toEqual({ id: "mem_1", title: "a", isLatest: true });
    reduce(s, "memory.updated", { memoryId: "mem_1", memory: { id: "mem_1", isLatest: false } });
    expect(s.entities.memory.mem_1.isLatest).toBe(false);
    expect(s.entities.memory.mem_1.title).toBe("a");
    const change = reduce(s, "memory.deleted", { memoryId: "mem_1" });
    expect(s.entities.memory.mem_1).toBeUndefined();
    expect(change).toMatchObject({ kind: "memory", action: "deleted", id: "mem_1" });
  });

  it("treats a soft-deleted lesson as removed and patches other row kinds by id", () => {
    const reduce = reducer();
    const s = emptyStore();
    reduce(s, "lesson.created", { id: "lsn_1", lesson: { id: "lsn_1", content: "x" } });
    reduce(s, "lesson.updated", { id: "lsn_1", lesson: { id: "lsn_1", content: "x", deleted: true } });
    expect(s.entities.lesson.lsn_1).toBeUndefined();
    reduce(s, "action.created", { id: "act_1", action: { id: "act_1", status: "pending" } });
    reduce(s, "action.updated", { id: "act_1", action: { id: "act_1", status: "done" } });
    expect(s.entities.action.act_1.status).toBe("done");
    reduce(s, "audit.created", { id: "aud_1", audit: { id: "aud_1", operation: "remember" } });
    expect(Object.keys(s.entities.audit)).toEqual(["aud_1"]);
  });

  it("applies session updates, activity counts and deletes", () => {
    const reduce = reducer();
    const s = emptyStore();
    reduce(s, "session.updated", { session: { id: "a", status: "active", observationCount: 1 } });
    reduce(s, "session.activity", { sessionId: "a", observationCount: 9 });
    expect(s.entities.session.a.observationCount).toBe(9);
    reduce(s, "session.activity", { sessionId: "missing", observationCount: 3 });
    expect(s.entities.session.missing).toBeUndefined();
    reduce(s, "session.deleted", { sessionId: "a" });
    expect(s.entities.session.a).toBeUndefined();
  });

  it("takes a forgotten name off the screen, and keeps the LLM summary that only a list carries", () => {
    const reduce = reducer();
    const s = emptyStore();
    const named = { id: "a", title: "call Ada", titleAt: "t", fallbackTitle: "Edited ada.ts", firstPrompt: "call Ada", firstPromptAt: "t", endedAt: "t" };
    s.entities.session.a = { ...named, summary: { title: "Cart fixed" } };
    reduce(s, "session.updated", { session: { id: "a", status: "active" } });
    expect(s.entities.session.a).toEqual({ id: "a", status: "active", summary: { title: "Cart fixed" } });
    // An agent can send a title at the start of the session, which is stored as its summary.
    reduce(s, "session.updated", { session: { id: "a", status: "active", summary: "call Ada" } });
    expect(s.entities.session.a).toEqual({ id: "a", status: "active", summary: { title: "Cart fixed" } });
    s.entities.session.b = { ...named, id: "b", summary: "call Ada" };
    reduce(s, "session.updated", { session: { id: "b", title: "add tests", titleAt: "t2" } });
    expect(s.entities.session.b).toEqual({ id: "b", title: "add tests", titleAt: "t2" });
  });

  it("takes counts, health and graph stats straight from the events", () => {
    const reduce = reducer();
    const s = emptyStore();
    reduce(s, "counts.changed", { counts: { memories: 4 } });
    expect(s.counts).toEqual({ memories: 4 });
    reduce(s, "health", { status: "degraded", health: { status: "degraded" }, circuitBreaker: { state: "open" }, functionMetrics: [{ functionId: "f" }], counts: { memories: 5 }, indexes: { bm25Documents: 2 } });
    expect(s.status).toBe("degraded");
    expect(s.counts).toEqual({ memories: 5 });
    expect(s.lastHealthAt).toBeGreaterThan(0);
    const g = reduce(s, "graph.changed", { source: "snapshot", stats: { totalNodes: 3 }, updatedAt: "t" });
    expect(g).toMatchObject({ kind: "graph", source: "snapshot" });
    expect(s.graph).toEqual({ stats: { totalNodes: 3 }, updatedAt: "t", resetAt: null });
    expect(reduce(s, "unknown.thing", {})).toBeNull();
  });
});

describe("viewer graph preview", () => {
  function preview() {
    const elements = {
      "graph-overview": { innerHTML: "" },
      "graph-summary": { innerHTML: "" },
      "graph-type-filter": { innerHTML: "" },
    };
    const graph = { loaded: true, hidden: {} as Record<string, boolean>, rev: 0 };
    const deps = [
      "setGraphData", "mergeGraphRows", "graphNodeList", "graphEdgeList", "graphPreviewEdges",
      "graphLocalDegrees", "graphDegree", "graphIsolatedCount", "graphNodeVisible", "graphTypeVisible", "graphNodeLabel",
      "graphProjectPath", "graphStats", "graphTotals", "graphTypeCounts", "graphTypeRank", "graphEdgeTypeCounts",
      "graphLlmMode", "graphLlmNote", "truncate", "setViewHtml", "renderGraphOverview", "renderGraphToolbar",
    ].map(extractFunction).join("\n");
    const noop = () => "";
    const f = runInNewContext(`
      ${deps}
      async ${extractFunction("fetchGraphDetail")}
      ({ setGraphData, renderGraphOverview, renderGraphToolbar, fetchGraphDetail })
    `, {
      graphProject: "", state: { graph }, store: {}, window: { matchMedia: () => ({ matches: false }) }, GRAPH_LLM_SETUP: "", GRAPH_TYPE_ORDER: [], NODE_TYPE_TEXT: {}, EDGE_TYPE_TEXT: {},
      document: { querySelector: () => null, getElementById: (id: keyof typeof elements) => elements[id] },
      api: async () => ({
        node: { id: "c", type: "file" }, degree: 1, relationsTotalExact: true,
        relations: [{ edgeId: "bc", type: "uses", direction: "in", neighbor: { id: "b" } }],
      }),
      esc: String, fmtNum: String, shapeSvg: noop, edgeSvg: noop, help: noop, cmdBlock: noop, curlPost: noop,
      renderGraphDetail: noop, syncGraphSim: noop, centerGraphOn: noop, requestGraphDraw: noop, renderGraphSearchResults: noop,
    });
    return { ...f, graph, elements };
  }

  const nodes = [{ id: "b", type: "concept" }, { id: "a", type: "concept" }];
  const edges = [{ id: "ab", type: "uses", sourceNodeId: "a", targetNodeId: "b" }];

  it("counts links outside a ranked slice without claiming an index sample is ranked", () => {
    const r = preview();
    const page = { nodes, edges: [], degrees: { a: 23, b: 339 }, truncated: true, totalNodes: 19598, totalEdges: 43009 };
    r.setGraphData({ ...page, fromSnapshot: true });
    r.renderGraphOverview();
    const overview = r.elements["graph-overview"];
    expect(overview.innerHTML).toContain("Showing the 2 most connected of 19598 nodes");
    expect(overview.innerHTML).toContain('<b>0</b><span>Unlinked');
    expect(overview.innerHTML).not.toContain("graph-toggle-unlinked");
    expect(overview.innerHTML).not.toContain("Sparse graph");
    expect(overview.innerHTML).toContain(">339<");
    expect(overview.innerHTML.indexOf(">339<")).toBeLessThan(overview.innerHTML.indexOf(">23<"));

    r.setGraphData({ ...page, fromSnapshot: false, degrees: { b: 339 } });
    r.renderGraphOverview();
    expect(overview.innerHTML).not.toContain("most connected of");
    expect(overview.innerHTML).toContain("No known links");
    expect(overview.innerHTML).not.toContain("Sparse graph");
  });

  it("keeps visible nodes keyboard-selectable when the preview has no links", () => {
    const r = preview();
    r.setGraphData({ nodes: [...nodes, { id: "c", type: "file" }], edges: [] });
    r.graph.hidden.file = true;
    r.renderGraphOverview();
    const html = r.elements["graph-overview"].innerHTML;
    const buttons = [...html.matchAll(/<button [^>]*data-action="graph-select" data-node-id="([^"]+)"/g)];
    expect(buttons.map((m) => m[1])).toEqual(["a", "b"]);
    expect(html).not.toContain("Most connected");
    expect(html).toContain("Sparse graph.");

    r.setGraphData({ nodes: [...nodes, { id: "c", type: "file" }], edges: [], truncated: true, totalNodes: 500 });
    r.renderGraphOverview();
    expect(r.elements["graph-overview"].innerHTML).not.toContain("Sparse graph.");
  });

  it("lists only connected nodes until their types are hidden", () => {
    const r = preview();
    r.setGraphData({ nodes: [...nodes, { id: "c", type: "file" }], edges });
    r.renderGraphOverview();
    const overview = r.elements["graph-overview"];
    expect(overview.innerHTML).toContain("Most connected in the preview");
    expect(overview.innerHTML).not.toContain('data-node-id="c"');
    r.graph.hidden.concept = true;
    r.renderGraphOverview();
    expect(overview.innerHTML).toContain('data-node-id="c"');
    expect(overview.innerHTML).not.toContain("Most connected");
  });

  it("connects a search hit already on the canvas when its detail supplies the missing edge", async () => {
    const r = preview();
    r.setGraphData({ nodes: [...nodes, { id: "c", type: "file" }], edges, truncated: true,
      totalNodes: 5000, totalEdges: 9000, degrees: { a: 1, b: 2 } });
    await r.fetchGraphDetail("c");
    expect(r.graph.degrees.c).toBe(1);
    expect(r.graph.edgeMap.bc).toMatchObject({ sourceNodeId: "b", targetNodeId: "c" });
    expect(r.elements["graph-summary"].innerHTML).toMatch(/3 of 5000 nodes.*2 of 9000 relations/);
    expect(r.elements["graph-overview"].innerHTML).toContain("<b>0</b><span>Unlinked");
  });

  it("refreshes toolbar counts when opening a neighbor outside the preview", async () => {
    const r = preview();
    r.setGraphData({ nodes, edges, totalNodes: 3, totalEdges: 2 });
    r.renderGraphToolbar();
    const summary = r.elements["graph-summary"];
    expect(summary.innerHTML).toMatch(/2 of 3 nodes.*1 of 2 relations/);
    await r.fetchGraphDetail("c");
    expect(summary.innerHTML).toMatch(/3 of 3 nodes.*2 of 2 relations/);
    expect(r.elements["graph-type-filter"].innerHTML).toContain("Only file (1)");
  });
});

describe("viewer navigation and shared components", () => {
  it("renders deferred graph compaction as requiring explicit maintenance, not completed", () => {
    const render = new Function("hrow", "esc", `${extractFunction("graphCompactionRowHtml")}\nreturn graphCompactionRowHtml;`)(
      (...args: unknown[]) => args, String,
    );
    expect(render({ state: "deferred" })).toEqual([
      "Provenance compaction", "deferred", null, expect.stringContaining("explicit maintenance"),
    ]);
  });

  it("parses deep links into a tab and an entity id", () => {
    const deps = ["normalizeTab", "decodePart", "parseRoute"].map(extractFunction).join("\n");
    const parse = new Function(
      `var TAB_IDS = ${viewer.match(/var TAB_IDS = (\[[^\]]*\]);/)?.[1]};\nvar TAB_ALIASES = ${viewer.match(/var TAB_ALIASES = (\{[^}]*\});/)?.[1]};\n${deps}\nreturn parseRoute;`,
    )() as (h: string) => { tab: string; id: string; obs: string; redirect: boolean };
    expect(parse("#memories/mem_abc")).toMatchObject({ tab: "memories", id: "mem_abc", obs: "", redirect: false });
    expect(parse("#sessions/ses%2Fone")).toMatchObject({ tab: "sessions", id: "ses/one" });
    expect(parse("#health")).toMatchObject({ tab: "health", id: "" });
    expect(parse("#nope/x")).toMatchObject({ tab: "dashboard", id: "x" });
    expect(parse("#sessions/ses_1?obs=obs%3A9")).toMatchObject({ tab: "sessions", id: "ses_1", obs: "obs:9" });
    expect(parse("#timeline/ses_1")).toMatchObject({ tab: "sessions", id: "ses_1", redirect: true });
  });

  it("every help tooltip used on a page has a glossary entry", () => {
    const glossaryBlock = viewer.slice(viewer.indexOf("var GLOSSARY = {"), viewer.indexOf("var state = {"));
    const keys = new Set([...glossaryBlock.matchAll(/^\s{6}(\w+): \{ term:/gm)].map((m) => m[1]));
    expect(keys.size).toBeGreaterThan(40);
    const used = new Set([...viewer.matchAll(/help\('(\w+)'\)/g)].map((m) => m[1]));
    for (const key of used) expect(keys.has(key), key).toBe(true);
  });

  it("empty states explain what, why and how, with commands aimed at the live origin", () => {
    const empty = extractFunction("emptyState");
    expect(empty).toMatch(/What this is/);
    expect(empty).toMatch(/Why it is empty/);
    expect(empty).toMatch(/How to fill it/);
    expect(extractFunction("apiBase")).toMatch(/return REST \+ '\/agentmemory';/);
    expect(viewer).not.toMatch(/localhost:3111/);
  });

  it("quotes the entire URL and JSON body in terminal examples", () => {
    const { curlGet, curlPost } = new Function("REST", [
      extractFunction("apiBase"), extractFunction("shellArg"), extractFunction("curlGet"),
      extractFunction("curlPost"), "return { curlGet, curlPost };",
    ].join("\n"))("http://127.0.0.1:7513");
    expect(curlGet("memories?limit=20&q=some%20text")).toBe(
      "curl 'http://127.0.0.1:7513/agentmemory/memories?limit=20&q=some%20text'",
    );
    expect(curlPost("remember", { content: "team's plan" })).toContain(
      "-d '{\"content\":\"team'\\''s plan\"}'",
    );
  });

  it("offers keyboard shortcuts for search, help and jumping between pages", () => {
    expect(viewer).toMatch(/if \(e\.key === '\/'\) \{\s*if \(focusPageSearch\(\)\) e\.preventDefault\(\);/);
    expect(viewer).toMatch(/if \(e\.key === '\?'\) \{\s*e\.preventDefault\(\);\s*openHelpOverlay\(\);/);
    expect(viewer).toMatch(/var jump = TAB_SHORTCUTS\[e\.key\.toLowerCase\(\)\];/);
    expect(viewer).toMatch(/role="tablist"/);
  });

  it("re-rendering identical HTML leaves the DOM alone, but a placeholder in between forces a render", () => {
    const setViewHtml = load<(el: Record<string, unknown>, html: string) => void>("setViewHtml");
    let writes = 0;
    const el: Record<string, unknown> & { firstElementChild?: object } = {};
    Object.defineProperty(el, "innerHTML", {
      set() {
        writes++;
        el.firstElementChild = {};
      },
    });
    setViewHtml(el, "<div>a</div>");
    setViewHtml(el, "<div>a</div>");
    expect(writes).toBe(1);
    setViewHtml(el, "<div>b</div>");
    expect(writes).toBe(2);
    el.firstElementChild = {};
    setViewHtml(el, "<div>b</div>");
    expect(writes).toBe(3);
  });

  it("token savings only counts sessions that produced observations", () => {
    const estimate = load<(s: Array<{ observationCount?: number }>, b: number) => { percent: number; saved: number }>(
      "estimateTokenSavings",
    );
    const busy = { observationCount: 100 };
    const empties = Array.from({ length: 50 }, () => ({ observationCount: 0 }));
    expect(estimate([busy, ...empties], 2000)).toEqual({ percent: 75, saved: 6000 });
    expect(estimate([{ observationCount: 10 }], 2000)).toEqual({ percent: 0, saved: 0 });
    expect(estimate([], 2000)).toEqual({ percent: 0, saved: 0 });
  });

  it("session summaries stored as objects render as text", () => {
    const summaryText = load<(v: unknown) => string>("summaryText");
    expect(summaryText({ title: "Fix auth", narrative: "long" })).toBe("Fix auth");
    expect(summaryText({ narrative: "Only narrative" })).toBe("Only narrative");
    expect(summaryText({ keyDecisions: ["a", "b"] })).toBe("a; b");
    expect(summaryText("plain")).toBe("plain");
    expect(summaryText(undefined)).toBe("");
    expect(viewer).not.toMatch(/s\.firstPrompt \|\| s\.summary \|\|/);
  });

  it("tags stored as a CSV string no longer break a tab", () => {
    const asTags = load<(v: unknown) => string[]>("asTags");
    expect(asTags("analysis, run,streamed")).toEqual(["analysis", "run", "streamed"]);
    expect(asTags(["feat", "prompts"])).toEqual(["feat", "prompts"]);
    expect(asTags(undefined)).toEqual([]);
    expect(viewer).not.toMatch(/\(a\.tags \|\| \[\]\)/);
    expect(viewer).not.toMatch(/\(l\.tags \|\| \[\]\)/);
  });

  it("live buffers are capped so a large sync backlog cannot freeze the tab", () => {
    expect(viewer).toMatch(/var LIVE_BUFFER_MAX = 200;/);
    expect(extractFunction("loadRecentObservations")).toMatch(/observations/);
    expect(extractFunction("consumeSseChunk")).toContain("frames.push(parsed)");
    expect(extractFunction("routeWsMessage")).toMatch(/observations\.length > LIVE_BUFFER_MAX/);
  });

  it("Rebuild Graph asks first, ignores repeat clicks, and reports the result", () => {
    const rebuild = extractFunction("rebuildGraph");
    expect(rebuild).toMatch(/if \(graphRebuilding\) return;/);
    expect(rebuild).toMatch(/window\.confirm\(/);
    expect(rebuild).toMatch(/!result \|\| !result\.success/);
    expect(rebuild).toMatch(/finally \{\s*graphRebuilding = false;/);
    expect(rebuild).not.toMatch(/loadGraph\(/);
  });

  it("Rebuild Graph follows the cursor to the end, also through calls that only read finished sessions", async () => {
    const answers = [
      { success: true, sessions: 3, batches: 1, nodes: 2, edges: 1, remainingSessions: 2, truncated: true, cursor: "s1", llmFailed: "busy" },
      { success: true, sessions: 3, batches: 0, nodes: 0, edges: 0, remainingSessions: 1, busySessions: 1, truncated: true, cursor: "s2" },
      { success: true, sessions: 3, batches: 1, nodes: 3, edges: 2, remainingSessions: 0, truncated: false },
    ];
    const sent: unknown[] = [];
    const state = { graph: { rebuildResult: "" } };
    const rebuild = new Function("state", "window", "apiPost", "renderGraphOverview", "renderGraphView",
      `var graphRebuilding = false; async ${extractFunction("rebuildGraph")}; return rebuildGraph;`,
    )(state, { confirm: () => true }, async (_path: string, body: unknown) => { sent.push(body); return answers.shift(); }, () => {}, () => {});
    await rebuild();
    expect(sent).toEqual([{ timeBudgetMs: 15000 }, { timeBudgetMs: 15000, cursor: "s1" }, { timeBudgetMs: 15000, cursor: "s2" }]);
    expect(state.graph.rebuildResult).toContain("5 nodes and 3 relations");
    expect(state.graph.rebuildResult).toContain("1 sessions were already being extracted. Build again later to check them.");
    expect(state.graph.rebuildResult).toContain("Some LLM calls failed");
  });

  it("Rebuild Graph waits for a whole call and says when another build is running", async () => {
    expect(upstreamTimeoutMs("/agentmemory/graph/build")).toBeGreaterThan(GRAPH_BUILD_BUDGET_MS + 60_000);
    expect(upstreamTimeoutMs("/agentmemory/graph/query")).toBe(10_000);
    const state = { graph: { rebuildResult: "" } };
    const rebuild = new Function("state", "window", "apiPost", "renderGraphOverview", "renderGraphView",
      `var graphRebuilding = false; async ${extractFunction("rebuildGraph")}; return rebuildGraph;`,
    )(state, { confirm: () => true }, async () => ({ success: false, busy: true }), () => {}, () => {});
    await rebuild();
    expect(state.graph.rebuildResult).toContain("Another build is running");
  });

  it("scopes copied graph MCP commands to the viewed project", () => {
    const render = extractFunction("renderGraphDetail");
    expect(render).toMatch(/memory_graph_query .*JSON.stringify\(\{.*project: graphProject/);
  });

  it("the graph never builds itself: loading only reads, a rebuild is always a user click", () => {
    const loader = extractFunction("loadGraph");
    expect(loader).not.toMatch(/graph\/build/);
    expect(loader).toContain("graphProject");
    expect(extractFunction("searchGraphRemote")).toContain("graphProject");
    expect(extractFunction("fetchGraphDetail")).toContain("graphProject");
    expect(loader).toMatch(/apiPost\('graph\/query', \{ limit: GRAPH_LIMIT, overview: true, project: graphProject \|\| undefined \}\)/);
  });

  it("graph.changed patches the loaded graph from the event payload and refetches only when it must", () => {
    const handler = extractFunction("handleGraphChange");
    expect(handler).toMatch(/if \(data\.delta && applyGraphDelta\(data\.delta\)\)/);
    expect(handler).toMatch(/if \(data\.source === 'items' && !data\.coveredBySnapshot\) scheduleGraphReload\(\);/);
    const reload = extractFunction("scheduleGraphReload");
    expect(reload).toMatch(/clearTimeout\(graphReloadTimer\)/);
    expect(reload).toMatch(/loadGraph\(\{ quiet: true \}\)/);
  });
});
