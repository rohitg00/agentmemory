import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync("src/viewer/index.html", "utf8");
const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)![1];
const parsed = ts.createSourceFile("viewer.js", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const names = [
  "esc", "copyBtn", "shortId", "entityHref", "entityLink", "idChip", "idKind", "anyIdLink",
  "apiBase", "shellArg", "curlGet", "tabNeeds", "crystalDetail", "resolveActionLinks",
  "graphTypeVisible", "graphNodeVisible", "graphNeighborhood", "graphBounds", "fitGraph",
  "sessionId", "replaySessionOptions", "replayPosition", "replayTrack", "replayDetailHtml", "selectReplaySession", "stopReplayTimer",
];
const functions = parsed.statements.filter((s) => ts.isFunctionDeclaration(s) && names.includes(s.name!.text))
  .map((s) => s.getText(parsed)).join("\n");

function viewer() {
  const graphSim = {
    w: 400, h: 300, panX: 0, panY: 0, zoom: 1,
    nodes: [
      { id: "center", type: "file", x: 0, y: 0, r: 12 },
      { id: "in", type: "file", x: -110, y: 40, r: 8 },
      { id: "out", type: "file", x: 110, y: -40, r: 8 },
      { id: "other", type: "file", x: 5000, y: 6000, r: 6 },
      { id: "hidden", type: "concept", x: 400, y: 600, r: 6 },
    ],
    edges: [
      { sourceNodeId: "center", targetNodeId: "out" },
      { sourceNodeId: "in", targetNodeId: "center" },
      { sourceNodeId: "center", targetNodeId: "hidden" },
    ],
  };
  const state = {
    graph: { hidden: { concept: true }, nodeMap: Object.fromEntries(graphSim.nodes.map((n) => [n.id, n])) },
    replay: { selectedId: "", timeline: null },
  };
  const apiGet = vi.fn();
  const setRouteEntity = vi.fn();
  const context = {
    graphSim, state, apiGet, setRouteEntity, renderReplay: vi.fn(), requestGraphDraw: vi.fn(),
    REST: "http://localhost:3113", ENTITY_TABS: { session: "sessions", action: "actions", lesson: "lessons", crystal: "crystals" },
    store: { entities: { session: {}, lesson: { lesson_x: { content: "Keep focus" } }, action: {} } },
    help: () => "", relTime: () => "", sessionPickerLabel: (s: { id: string }) => s.id,
  };
  const ui = runInNewContext(`${functions}\n({${names.join(",")}})`, context);
  return { ui, state, graphSim, apiGet, setRouteEntity };
}

describe("viewer evidence navigation", () => {
  it("keeps prose lessons intact and links IDs to their own source", () => {
    const { ui } = viewer();
    const text = "A lesson from a model can be much longer than a record ID. Keep <all> of it.";
    const body = ui.crystalDetail({
      id: "crys_1", project: "a & b", sessionId: "a/b c", narrative: "<example>",
      lessons: ["lesson_x", text], keyOutcomes: ["Restored keyboard focus"], sourceActionIds: ["act_x"],
    });
    expect(body).toContain("a &amp; b");
    expect(body).toContain("&lt;example&gt;");
    expect(body).toContain("Keep &lt;all&gt; of it.");
    expect(body).toContain('href="#lessons/lesson_x"');
    expect(body).toContain('href="#actions/act_x"');
    expect(body).toContain('href="#replay/a%2Fb%20c"');
    expect(body).toContain("crystals?sessionId=a%2Fb%20c");
    expect(body).toContain("Restored keyboard focus");
  });

  it("opens crystals without waiting for every action and ignores detached links", async () => {
    const { ui, apiGet } = viewer();
    expect(ui.tabNeeds("crystals")).not.toContain("action");
    const links = [{ isConnected: true, textContent: "x" }, { isConnected: false, textContent: "y" }];
    apiGet.mockResolvedValueOnce({ action: { id: "x", title: "First" } })
      .mockResolvedValueOnce({ action: { id: "y", title: "Stale" } });
    await ui.resolveActionLinks({ querySelectorAll: () => links }, ["x", "y"]);
    expect(links.map((l) => l.textContent)).toEqual(["First", "y"]);
  });

  it("frames both directions without fitting unrelated or hidden graph nodes", () => {
    const { ui, graphSim } = viewer();
    const subset = ui.graphNeighborhood("center");
    expect([...subset].sort()).toEqual(["center", "in", "out"]);
    ui.fitGraph(subset);
    const { panX, panY, zoom, w, h } = graphSim;
    expect(zoom).toBeGreaterThan(1);
    for (const node of graphSim.nodes.filter((n) => subset.has(n.id))) {
      expect(Math.abs(node.x * zoom + panX - w / 2)).toBeLessThan(w / 2);
      expect(Math.abs(node.y * zoom + panY - h / 2)).toBeLessThan(h / 2);
    }
  });

  it("places replay events by elapsed time and handles recordings with zero duration", () => {
    const { ui } = viewer();
    const events = [{ offsetMs: 0 }, { offsetMs: 80, kind: "tool_error", label: "<fail>" }, { offsetMs: 100 }];
    const track = ui.replayTrack({ events, totalDurationMs: 100 }, 1, 80);
    expect(track).toContain('aria-valuenow="2"');
    expect(track).toContain("&lt;fail&gt;");
    expect(track).toContain('class="error" d="M80.00 0v24"');
    expect(ui.replayPosition({ events, totalDurationMs: 0 }, 1)).toBe(50);
    expect(ui.replayPosition({ events: [{}], totalDurationMs: 0 }, 0)).toBe(0);
  });

  it("keeps linked sessions selectable and clearable outside the first page", () => {
    const { ui } = viewer();
    const options = ui.replaySessionOptions([{ id: "recent" }], "old<&");
    expect(options).toContain('<option value="">Pick a session');
    expect(options).toContain('<option value="old&lt;&amp;" selected>old&lt;&amp;</option>');
    expect(ui.replaySessionOptions([{ id: "recent" }], "recent").match(/value="recent"/g)).toHaveLength(1);
    expect(html).not.toContain("data-replay-session");
  });

  it("keeps the latest replay selection when a previous request finishes late", async () => {
    const { ui, apiGet, setRouteEntity, state } = viewer();
    let resolveFirst!: (data: unknown) => void;
    apiGet.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ success: true, timeline: { events: ["new"] } });
    const previous = ui.selectReplaySession("first");
    await ui.selectReplaySession("second");
    resolveFirst({ success: true, timeline: { events: ["old"] } });
    await previous;
    expect(setRouteEntity).toHaveBeenLastCalledWith("replay", "second");
    expect(state.replay.timeline).toEqual({ events: ["new"] });
  });
});
