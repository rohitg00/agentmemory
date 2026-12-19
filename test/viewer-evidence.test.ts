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
  "graphEdgeList", "graphLocalDegrees", "graphTypeVisible", "graphNodeVisible", "graphNeighborhood", "graphBounds", "fitGraph",
  "sessionId", "sessionTitle", "sessionProject", "sessionDisplayName", "sessionSubtitle", "sessionWentQuiet", "sessionRunning", "sessionStatusBadge", "shortSessionId", "stripPastedBanner", "sessionPreview", "promptDetailHtml", "truncate", "summaryText", "sessionRowHtml", "sessionDuration",
  "replayHeadingHtml", "replayPickerHtml", "replayIcon", "replayMatches", "replayRowHtml", "renderReplayResults", "replayEventLabel",
  "setViewHtml", "fmtNum", "absTime", "formatTime", "timeAgo", "replayPosition", "replayTrack", "replayDetailHtml",
  "selectReplaySession", "stopReplayTimer",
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
    graph: {
      rev: 1,
      hidden: { concept: true },
      nodeMap: Object.fromEntries(graphSim.nodes.map((n) => [n.id, n])),
      edgeMap: Object.fromEntries(graphSim.edges.map((e, i) => [i, e])),
    },
    sessions: { filters: {}, selectedId: null },
    replay: { selectedId: "", timeline: null, page: 1, search: "", requestSeq: 0 },
  };
  const apiGet = vi.fn();
  const setRouteEntity = vi.fn();
  const results = { innerHTML: "" };
  const count = { textContent: "" };
  const clear = { hidden: true };
  const context = {
    document: {
      getElementById: (id: string) => id === "replay-results" ? results : count,
      querySelector: () => clear,
    },
    REPLAY_PAGE_SIZE: 2,
    graphSim, state, apiGet, setRouteEntity, renderReplay: vi.fn(), requestGraphDraw: vi.fn(),
    REST: "http://localhost:3113", ENTITY_TABS: { session: "sessions", action: "actions", lesson: "lessons", crystal: "crystals" },
    store: { entities: { session: {}, lesson: { lesson_x: { content: "Keep focus" } }, action: {} } },
    help: () => "", relTime: () => "",
  };
  const ui = runInNewContext(`${functions}\n({${names.join(",")}})`, context);
  return { ui, state, graphSim, apiGet, setRouteEntity, results, count, clear };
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
    expect(body).toContain("crystals?crystalId=crys_1");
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

  it("normalizes the recorded prompt before shortening the timeline and slider label", () => {
    const { ui } = viewer();
    const body = '<task-notification><output-file>' + "logs/".repeat(40) + '</output-file><summary>Tests & lint passed</summary></task-notification>';
    const event = { kind: "prompt", label: body.slice(0, 79) + "…", body, offsetMs: 0 };
    expect(ui.replayEventLabel(event)).toBe("Tests & lint passed");
    expect(ui.replayTrack({ events: [event] }, 0, 0)).toContain('aria-valuetext="Tests &amp; lint passed"');
    expect(ui.replayEventLabel({ ...event, body: "x".repeat(120) })).toBe("x".repeat(79) + "…");
    expect(ui.replayEventLabel({ kind: "prompt", label: "[Image #1] Check logs" })).toBe("Check logs");
    expect(ui.replayEventLabel({ ...event, kind: "response" })).toBe(event.label);
  });

  it("links to a session outside the loaded page and lets the user change it", async () => {
    const { ui, apiGet, state, setRouteEntity } = viewer();
    const id = 'old<&"/id';
    const heading = ui.replayHeadingHtml(id);
    expect(heading).toContain("old&lt;&amp;&quot;/id");
    expect(heading).toContain('href="#sessions/old%3C%26%22%2Fid"');
    expect(heading).toContain('data-action="replay-change"');
    expect(ui.replayPickerHtml()).toContain('id="replay-search"');
    expect(html).not.toContain("replay-session-select");

    apiGet.mockResolvedValueOnce({ success: true, timeline: { events: ["older"] } });
    await ui.selectReplaySession(id);
    expect(apiGet).toHaveBeenCalledWith("replay/load?sessionId=old%3C%26%22%2Fid");
    expect(state.replay.timeline).toEqual({ events: ["older"] });
    await ui.selectReplaySession("");
    expect(setRouteEntity).toHaveBeenLastCalledWith("replay", "");
    expect(state.replay.timeline).toBeNull();
  });

  it("searches every loaded row and keeps the filter across live updates", () => {
    const { ui, state, results, count, clear } = viewer();
    const rows = [
      { id: "1", project: "store" },
      { id: "2", project: "web" },
      { id: "3-a", agentId: "Codex", project: "tools", firstPrompt: "Inspect the parser" },
    ];
    ui.renderReplayResults(rows);
    expect(results.innerHTML).toContain('data-action="replay-more"');
    expect(results.innerHTML).not.toContain("3-a");
    expect(clear.hidden).toBe(true);
    state.replay.page++;
    ui.renderReplayResults(rows);
    expect(results.innerHTML).toContain("3-a");
    expect(results.innerHTML).not.toContain('data-action="replay-more"');
    for (const query of [" 3-A ", "CODEX", "tools", "parser"]) {
      state.replay.search = query;
      ui.renderReplayResults(rows);
      expect(count.textContent).toBe("1 of 3 loaded");
      expect(clear.hidden).toBe(false);
      expect(results.innerHTML).toContain("3-a");
    }
    ui.renderReplayResults([{ id: "4", firstPrompt: "Parser tests" }, ...rows]);
    expect(count.textContent).toBe("2 of 4 loaded");
    expect(results.innerHTML).toContain("Parser tests");
    state.replay.search = "no match";
    ui.renderReplayResults(rows);
    expect(results.innerHTML).toContain("No sessions match");
    expect(results.innerHTML).not.toContain("replay-select");
  });

  it("leads with the title and keeps the project and prompt beside it", () => {
    const { ui } = viewer();
    const session = { id: "1", project: "/src/shop", title: "Fix the cart total", titleAt: "2026-12-19T10:00:00Z", firstPrompt: "status?" };
    for (const render of [ui.replayRowHtml, ui.sessionRowHtml]) {
      expect(render(session)).toMatch(/Fix the cart total<[\s\S]*>shop<[\s\S]*|Fix the cart total<[\s\S]*status\?/);
      expect(render(session)).toContain(">shop<");
      expect(render(session)).toContain("status?");
      expect(render({ ...session, firstPrompt: "Fix the cart total" }).match(/Fix the cart total</g)).toHaveLength(1);
      expect(render({ id: "2", project: "shop" })).toContain("No prompt recorded");
    }
    expect(ui.replayHeadingHtml("1", session)).toContain(">Fix the cart total</h2>");
    expect(ui.replayMatches(session, "cart total")).toBe(true);
  });

  it("keeps markup and paths out of previews without changing the original prompt or code", () => {
    const { ui } = viewer();
    const prompt = '<task-notification><output-file>/tmp/job</output-file><summary>Check <file></summary></task-notification>';
    const firstPrompt = '[Image #7] <pasted_content id="x">Use <button> and & in the example</pasted_content>';
    const session = { id: 'x"><img>', agentId: "<agent>", project: "<tool>", firstPrompt };
    for (const render of [ui.replayRowHtml, ui.sessionRowHtml]) {
      const row = render(session);
      expect(row).toContain('data-session-id="x&quot;&gt;&lt;img&gt;"');
      expect(row).toContain("Use &lt;button&gt; and &amp; in the example");
      expect(row).toContain("&lt;agent&gt;");
      expect(row).toContain("&lt;tool&gt;");
      expect(row).not.toMatch(/pasted_content|Image #|<img>/);
      expect(render({ id: "x", firstPrompt: prompt })).not.toContain("/tmp/job");
    }
    expect(session.firstPrompt).toBe(firstPrompt);
    const detail = ui.replayDetailHtml({ kind: "prompt", body: firstPrompt });
    expect(detail).toContain("<summary>Recorded prompt</summary>");
    const saved = { firstPrompt: ('<pasted_content id="x">' + "a".repeat(250)).slice(0, 200) };
    const excerpt = ui.promptDetailHtml(saved, "ses-prompt");
    expect(excerpt).toContain("<summary>Saved prompt excerpt</summary>");
    expect(excerpt).toContain("&lt;pasted_content");
    expect(ui.promptDetailHtml({ summary: saved.firstPrompt }, "ses-prompt")).not.toContain("<details");
    expect(detail).toContain("&lt;pasted_content");
    expect(detail).toContain('class="replay-narrative">Use &lt;button&gt; and &amp; in the example</div>');
    expect(ui.replayDetailHtml({ kind: "prompt", body: "x\n  y" })).toContain("x\n  y");
    expect(ui.sessionPreview({ firstPrompt: "<task-notification><summary>Build finished</summary>" })).toBe("Build finished");
    expect(ui.sessionPreview({ firstPrompt: "<task-notification><output-file>/tmp/job" })).toBe("Task notification");
    expect(ui.sessionPreview({ firstPrompt: "[Image #4]", summary: { title: "Navigation review" } })).toBe("Navigation review");
    expect(ui.sessionPreview({ firstPrompt: "Keep <div> in code" })).toBe("Keep <div> in code");
  });

  it("only strips a terminal banner at the end of a pasted block", () => {
    const { ui } = viewer();
    const banner = "__ ___// ____ ____ __ __";
    const block = '<pasted_content id="abc">';
    expect(ui.sessionPreview({ firstPrompt: '[Image #7] ' + block + 'Check the changelog ' + banner })).toBe("Check the changelog");
    expect(ui.sessionPreview({ firstPrompt: block + 'Keep <button> and __init__' })).toBe("Keep <button> and __init__");
    expect(ui.sessionPreview({ firstPrompt: block + 'Review ________ next' })).toBe("Review ________ next");
    expect(ui.sessionPreview({ firstPrompt: block + banner + ' in code' })).toBe(banner + " in code");
    expect(ui.sessionPreview({ firstPrompt: banner })).toBe(banner);
    const plain = "Review " + "__ ".repeat(4000) + "the changelog";
    expect(ui.sessionPreview({ firstPrompt: block + plain })).toBe(plain);
  });

  it("ignores a late recording when the same session was reopened", async () => {
    const { ui, apiGet, state } = viewer();
    let finish!: (data: unknown) => void;
    apiGet.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ success: true, timeline: { events: ["new"] } });
    const request = ui.selectReplaySession("one");
    await ui.selectReplaySession("");
    await ui.selectReplaySession("one");
    finish({ success: true, timeline: { events: ["stale"] } });
    await request;
    expect(state.replay.timeline).toEqual({ events: ["new"] });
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
