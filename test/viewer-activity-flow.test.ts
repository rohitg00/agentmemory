import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync("src/viewer/index.html", "utf8");
const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)![1];
const source = ts.createSourceFile("viewer.js", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const names = [
  "activitySeries", "activityChart", "activityReadout", "overviewActivity", "bindActivityChart", "selectActivityRange",
  "sessionId", "applyEntityEvent", "applySessionNews", "fetchSessions", "mergeSessionRows", "loadRecentObservations", "showTab", "tabNeeds", "loadActivity",
  "routeWsMessage", "liveSessionObservation", "obsMatchesDetail", "newSessionDetail", "obsType",
  "replaceBucket", "entityKey", "sessionKey", "entityList", "latestMemories", "sortByTimeDesc", "fmtNum", "esc", "truncate",
  "graphFlowModel", "graphFlowLayout", "graphFlowHtml", "graphNodeList", "graphEdgeList", "graphNodeVisible",
  "graphTypeVisible", "graphDetailRelations", "graphNodeLabel", "stopGraphTrace", "traceGraphFlow", "setGraphMode",
  "handleGraphAction", "clearGraphView", "syncGraphSim", "requestGraphDraw",
  "graphProjectPath", "fetchGraphDetail", "renderGraphFlow", "setViewHtml",
];
const functions = source.statements
  .filter((s) => ts.isFunctionDeclaration(s) && names.includes(s.name!.text))
  .map((s) => s.getText(source)).join("\n");

function viewer() {
  const graph = {
    mode: "network", loaded: true, flowHistory: [], hidden: {}, selectedId: null, detail: { flowStale: false },
    nodeMap: {}, edgeMap: {}, resetSeq: 0, requestSeq: 0, searchRequestSeq: 0, rev: 0,
  };
  const state = {
    graph, activeTab: "graph", dashboard: { range: 30 }, memories: {}, sessions: {},
    activity: { loaded: false, observations: [] },
  };
  const context = {
    state, store: { loaded: { memory: true, session: true }, entities: { session: {} } },
    ACTIVITY_SESSIONS: 10, LIVE_BUFFER_MAX: 200, eventSeq: 0, connectedSeq: 0, sessionNews: {}, markDirty: vi.fn(),
    tabRendered: {}, tabDirty: {}, renderTab: vi.fn(), renderActivity: vi.fn(),
    document: { hidden: false, getElementById: vi.fn(), querySelector: vi.fn(), querySelectorAll: vi.fn<() => unknown[]>(() => []) },
    window: { matchMedia: vi.fn(() => ({ matches: false })) },
    graphProject: "", graphSim: {}, graphReloadTimer: null, setRouteEntity: vi.fn(), renderGraphOverview: vi.fn(),
    api: vi.fn(), mergeGraphRows: vi.fn(),
    renderGraphDetail: vi.fn(), renderGraphView: vi.fn(), selectGraphNode: vi.fn(),
    shapeSvg: () => "<svg></svg>", skeleton: () => "<div>Loading</div>",
    requestAnimationFrame: vi.fn(), apiGet: vi.fn(), apiPost: vi.fn(),
  };
  const ui = runInNewContext(functions + "\n({" + names.join(",") + "})", context);
  return { ui, ...context };
}

describe("Overview activity", () => {
  it("refreshes session headers and only fetches history for the session detail or loaded Activity", async () => {
    const { ui, state, apiGet } = viewer();
    const sessions = [{ id: "one" }, { id: "two / 2" }];
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith("sessions?")) return { sessions };
      const sessionId = new URLSearchParams(path.split("?")[1]).get("sessionId");
      return { observations: [{ sessionId, id: "event-" + sessionId }] };
    });

    await ui.loadRecentObservations();
    expect(ui.entityList("session")).toEqual(sessions);
    expect(apiGet.mock.calls).toEqual([["sessions?limit=10"]]);

    const detail = { ...ui.newSessionDetail("two / 2"), loading: false };
    Object.assign(state.sessions, { detail });
    apiGet.mockClear();
    await ui.loadRecentObservations();
    expect(apiGet.mock.calls).toEqual([["sessions?limit=10"], ["observations?sessionId=two%20%2F%202&limit=100"]]);
    expect(detail.obs).toEqual([{ sessionId: "two / 2", id: "event-two / 2" }]);

    state.activity.loaded = true;
    await ui.loadRecentObservations();
    expect(state.activity.observations).toHaveLength(2);
    expect(detail.obs).toHaveLength(1);
  });

  it("shares the initial Activity load between tab navigation and connection sync", async () => {
    const { ui, state, apiGet } = viewer();
    state.activeTab = "activity";
    ui.replaceBucket("session", [{ id: "one" }]);
    apiGet.mockResolvedValue({ observations: [{ id: "event" }] });
    await Promise.all([ui.showTab("activity"), ui.showTab("activity")]);
    expect(apiGet).toHaveBeenCalledOnce();
    expect(state.activity).toMatchObject({ loaded: true, observations: [{ id: "event" }] });
    state.activity.loaded = false;
    await ui.showTab("activity");
    expect(apiGet).toHaveBeenCalledTimes(2);
  });

  it("keeps live observations and updates that arrive while Activity history is loading", async () => {
    const { ui, state, apiGet } = viewer();
    state.activeTab = "activity";
    ui.replaceBucket("session", [{ id: "one" }]);
    let resolve!: (result: unknown) => void;
    apiGet.mockReturnValue(new Promise((done) => { resolve = done; }));
    const loading = ui.showTab("activity");
    const current = { id: "updated", sessionId: "one", type: "file_read" };
    const latest = { id: "live", sessionId: "one" };
    ui.routeWsMessage({ observation: current, fresh: true });
    ui.routeWsMessage({ observation: latest, fresh: true });
    resolve({ observations: [{ ...current, type: "other" }, { id: "history" }] });
    await loading;
    expect(state.activity.observations).toEqual([latest, current, { id: "history" }]);
  });

  it.each([true, false])("changes only the chart region, retaining focus and pointer motion (%s)", (animate) => {
    const { ui, document } = viewer();
    const pair = { outerHTML: "", classList: { add: vi.fn() } };
    const target = { id: "activity-range-7", dataset: { days: "7" }, closest: () => pair };
    const replacement = { focus: vi.fn() };
    const dashboard = { innerHTML: "unchanged", __renderedHtml: "cached" };
    Object.assign(document, { activeElement: target });
    document.querySelector.mockReturnValue(pair);
    document.getElementById.mockImplementation((id) => id === "view-dashboard" ? dashboard : id === target.id ? replacement : null);
    ui.selectActivityRange(target, animate);
    expect(pair.outerHTML).toContain("Memory saves in the last 7 days");
    expect(dashboard).toEqual({ innerHTML: "unchanged", __renderedHtml: null });
    expect(replacement.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(pair.classList.add.mock.calls).toEqual(animate ? [["range-change"]] : []);
  });

  it("uses local calendar days, counts each latest version once and excludes invalid dates", () => {
    const { ui } = viewer();
    const local = (day: number, hour: number) => new Date(2026, 2, day, hour, 55).toISOString();
    ui.replaceBucket("memory", [
      { id: "a", createdAt: local(8, 1) },
      { id: "a", createdAt: local(1, 1), updatedAt: local(8, 23) },
      { id: "previous", isLatest: false, createdAt: local(8, 23) },
      { id: "b", createdAt: local(2, 0) },
      { id: "outside", createdAt: local(1, 23) },
      { id: "future", createdAt: local(9, 0) },
      { id: "invalid", createdAt: "not a date" },
    ]);
    ui.replaceBucket("session", [
      { sessionId: "s", startedAt: local(8, 13) }, { id: "s", startedAt: local(8, 12) }, { id: "empty" },
    ]);
    const daily = (range: number) => ui.activitySeries(ui.latestMemories(), ui.entityList("session"), range, new Date(2026, 2, 8, 23, 59));
    const week = daily(7);
    expect(week.days).toHaveLength(7);
    expect(week.days[0]).toMatchObject({ label: "Mar 2", saves: 1, starts: 0 });
    expect(week.days[6]).toMatchObject({ label: "Mar 8", saves: 1, starts: 1 });
    expect(week).toMatchObject({ saves: 2, starts: 1, projects: [{ name: "Unassigned", saves: 2 }] });
    expect(daily(30)).toMatchObject({ saves: 3, starts: 1 });
  });

  it("ranks the same period's projects, disambiguates names and explains partial or unavailable data", () => {
    const { ui, state, store } = viewer();
    const createdAt = new Date().toISOString();
    const rows = ["/apps/docs", "/site/docs", "/site/docs", '<x title="bad">'].map((project) => ({ project, createdAt }));
    Object.assign(state.memories, { nextCursor: "more" });
    const charts = ui.overviewActivity(rows, []);
    expect(charts).toContain("Latest versions by last save");
    expect(charts).toContain("Partial history");
    expect(charts).toContain("/apps/docs");
    expect(charts).toContain("/site/docs</span><strong>2</strong>");
    expect(charts).toContain("&lt;x title=&quot;bad&quot;&gt;");
    expect(charts).not.toContain("<x ");
    expect(charts.match(/class="activity-stack"/g)).toHaveLength(1);
    expect(ui.overviewActivity([], [{ startedAt: createdAt }])).toContain("No memories saved");
    expect(ui.overviewActivity([], [])).not.toContain('role="slider"');
    store.loaded.session = false;
    expect(ui.overviewActivity([], [])).toContain("Loading");
    Object.assign(state.sessions, { loadError: true });
    expect(ui.overviewActivity([], [])).toContain('data-action="activity-retry"');
  });

  it("supports keyboard and touch inspection and keeps the inspected day through live updates", () => {
    const { ui, document, state, apiGet } = viewer();
    state.dashboard.range = 7;
    const saves = [{ createdAt: new Date().toISOString() }];
    ui.overviewActivity(saves, []);
    const attrs = new Map<string, string>([["aria-valuenow", "7"]]);
    const chart: Record<string, any> = {
      children: Array.from({ length: 7 }, () => ({ classList: { add: vi.fn(), remove: vi.fn() } })),
      getAttribute: (name: string) => attrs.get(name),
      setAttribute: (name: string, value: string) => attrs.set(name, String(value)),
      setPointerCapture: vi.fn(), getBoundingClientRect: () => ({ left: 20, width: 210 }),
    };
    document.getElementById.mockImplementation((id) => id === "activity-days" ? chart : {});
    ui.bindActivityChart();
    for (const [key, index] of [["Home", "1"], ["ArrowRight", "2"], ["End", "7"], ["ArrowLeft", "6"]]) {
      chart.onkeydown({ key, preventDefault: vi.fn() });
      expect(attrs.get("aria-valuenow")).toBe(index);
    }
    chart.onpointerdown({ button: 0, pointerId: 1, clientX: 125 });
    expect(attrs.get("aria-valuenow")).toBe("4");
    const refreshed = ui.overviewActivity(saves, [{ startedAt: new Date().toISOString() }]);
    expect(refreshed).toContain('aria-valuemax="7" aria-valuenow="4"');
    expect(refreshed).toContain("Sessions started <strong>1</strong>");
    expect(apiGet).not.toHaveBeenCalled();
  });
});

function connected() {
  const rig = viewer();
  const node = (id: string, type = "file") => ({ id, type, name: id });
  const edge = (sourceNodeId: string, targetNodeId: string, id: string) => ({ sourceNodeId, targetNodeId, id, type: "uses" });
  Object.assign(rig.state.graph, {
    nodeMap: { a: node("a"), b: node("b"), c: node("c"), hidden: node("hidden", "error") },
    edgeMap: {
      first: edge("a", "b", "one"), second: edge("b", "c", "two"), duplicate: edge("a", "b", "dup"),
      self: edge("a", "a", "self"), hidden: edge("hidden", "a", "hidden"), unknown: edge("a", "missing", "unknown"),
    },
    hidden: { error: true }, degrees: { a: 777 },
  });
  return rig;
}

describe("Directed flow", () => {
  it("uses visible connections for the default center without selecting it or requesting details", () => {
    const { ui, state, selectGraphNode, apiGet, apiPost, requestAnimationFrame } = connected();
    const graph = state.graph;
    expect(graph.mode).toBe("network");
    ui.setGraphMode("flow");
    ui.syncGraphSim(true);
    expect(ui.graphFlowModel()).toMatchObject({
      subject: { id: "b" }, incoming: [{ neighbor: { id: "a" } }], outgoing: [{ neighbor: { id: "c" } }],
    });
    expect(graph.selectedId).toBeNull();
    expect(apiGet).not.toHaveBeenCalled();
    expect(apiPost).not.toHaveBeenCalled();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    ui.handleGraphAction("graph-flow-node", { getAttribute: () => "a" });
    expect(selectGraphNode).toHaveBeenCalledWith("a");
    ui.handleGraphAction("graph-flow-back", { getAttribute: () => null });
    expect(selectGraphNode).toHaveBeenCalledWith("b");
    ui.clearGraphView();
    expect(graph).toMatchObject({ mode: "flow", flowHistory: [], tracePending: false, selectedId: null });
    expect(ui.graphFlowModel()).toBeNull();
  });

  it("includes fresh detail-only links, ignores stale links and escapes node and relation names", () => {
    const { ui, state } = connected();
    const detail = { id: "a", stale: false, data: { relations: [
      { edgeId: "extra", direction: "in", type: "<reads>", neighbor: { id: "id\"bad", type: "file", name: "<unsafe>" } },
    ] } };
    Object.assign(state.graph, { selectedId: "a", detail });
    const model = ui.graphFlowModel();
    expect(model.incoming).toHaveLength(1);
    expect(model.outgoing).toHaveLength(1);
    const markup = ui.graphFlowHtml(model, 700);
    expect(markup).toContain('data-node-id="id&quot;bad"');
    expect(markup).toContain("&lt;unsafe&gt;");
    expect(markup).toContain("&lt;reads&gt;");
    expect(markup).not.toContain("<unsafe>");
    detail.stale = true;
    expect(ui.graphFlowModel().incoming).toEqual([]);
    state.graph.edgeMap = {};
    expect(ui.graphFlowHtml(ui.graphFlowModel(), 288)).toContain("No visible connections");
    Object.assign(state.graph.hidden, { file: true });
    expect(ui.graphFlowModel()).toBeNull();
  });

  it("does not restore removed nodes when a detail lookup outlives the graph preview", async () => {
    const { ui, state, api, mergeGraphRows } = connected();
    api.mockResolvedValue({ node: { id: "gone" }, relations: [] });
    const pending = ui.fetchGraphDetail("gone");
    state.graph.detail.flowStale = true;
    await pending;
    expect(mergeGraphRows).not.toHaveBeenCalled();
  });

  it("keeps focus on the current neighbor when a delayed detail redraws the board", () => {
    const { ui, state, document } = connected();
    state.graph.mode = "flow";
    const focused = { isConnected: false, getAttribute: () => "graph-flow-node", dataset: { nodeId: "c" } };
    const neighbor = { dataset: { nodeId: "c" }, focus: vi.fn() };
    const center = { dataset: { nodeId: "b" }, focus: vi.fn() };
    Object.assign(document, { activeElement: focused });
    document.getElementById.mockReturnValue({
      clientWidth: 750, contains: () => true, querySelectorAll: () => [center, neighbor], querySelector: () => center,
    });
    ui.renderGraphFlow();
    expect(neighbor.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(center.focus).not.toHaveBeenCalled();
  });

  it.each([288, 450, 630, 880, 1300])("connects card ports with bounded routes at %ipx", (width) => {
    const { ui } = connected();
    const model = ui.graphFlowModel();
    model.incoming = Array(8).fill(model.incoming[0]);
    model.outgoing = Array(6).fill(model.outgoing[0]);
    const board = ui.graphFlowLayout(model, width);
    expect(board.stacked).toBe(width < 630);
    expect(board.nodes).toHaveLength(board.stacked ? 7 : 9);
    expect(board.width).toBeLessThanOrEqual(width);
    const [center, ...neighbors] = board.nodes;
    const markup = ui.graphFlowHtml(model, width);
    expect(markup).toContain("of 14");
    for (const [i, link] of board.links.entries()) {
      const neighbor = neighbors[i];
      const from = link.side === "in" ? neighbor : center;
      const to = link.side === "in" ? center : neighbor;
      expect(link.x1).toBe(from.x + (board.stacked ? 0 : from.w));
      expect(link.x2).toBe(to.x);
      expect(Math.abs(link.y1 - from.y)).toBeLessThan(from.h / 2);
      expect(Math.abs(link.y2 - to.y)).toBeLessThan(to.h / 2);
      expect(link.d).toContain(" Q");
      expect(markup).toContain('d="' + link.d + '"');
      expect(markup).toContain("offset-path:path('" + link.d + "')");
    }
  });

  it("cancels prior particles and suppresses motion in a hidden graph or reduced motion mode", () => {
    const { ui, state, document, window } = connected();
    const cancel = vi.fn();
    const dot = { animate: vi.fn(), getAnimations: () => [{ cancel }], classList: { contains: () => false } };
    document.getElementById.mockReturnValue({ querySelectorAll: () => [dot] });
    document.querySelectorAll.mockReturnValue([dot]);
    state.graph.mode = "flow";
    ui.traceGraphFlow();
    expect(dot.animate).toHaveBeenCalledOnce();
    expect(dot.animate.mock.calls[0][1].iterations ?? 1).toBe(1);
    window.matchMedia.mockReturnValue({ matches: true });
    ui.traceGraphFlow();
    window.matchMedia.mockReturnValue({ matches: false });
    document.hidden = true;
    ui.traceGraphFlow();
    expect(cancel).toHaveBeenCalledTimes(3);
    expect(dot.animate).toHaveBeenCalledOnce();
  });
});
