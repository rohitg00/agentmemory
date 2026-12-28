import { expect, it } from "vitest";
import { present } from "../src/mcp/app/present.js";
import { filterEntries, type Fields } from "../src/mcp/app/results.js";

function view(name: string, payload: unknown, input: Fields = {}) {
  return present(`memory_${name}`, { content: [{ type: "text", text: JSON.stringify(payload) }] }, input);
}

it("builds a directed graph from returned live nodes only, preserving the user's starting point", () => {
  const nodes = ["app", "db", "cache"].map(id => ({ id, name: id, type: "library" }));
  const link = { sourceNodeId: "app", targetNodeId: "db", type: "depends_on" };
  const page = view("graph_query", {
    nodes: [...nodes, nodes[0], { id: "other", stale: true }],
    edges: [link, { ...link, targetNodeId: "cache" }, { ...link, isLatest: false }, { ...link, targetNodeId: "other" }],
    truncated: true,
  }, { startNodeId: "db" });
  expect(page.entries).toHaveLength(3);
  expect(page.initial).toBe("map");
  expect(page.graph).toEqual({ focus: 1, links: [
    { from: 0, to: 1, relation: "depends on" }, { from: 0, to: 2, relation: "depends on" },
  ] });
  expect(page.notice).toContain("part");
  expect(view("graph_query", { nodes, edges: [] }).initial).toBe("list");
});

it("shows relation distance and confidence without guessing connectivity", () => {
  const related = view("relations", { results: [{ memory: { id: "memo", title: "Original" }, hop: 2, confidence: 0.7 }] });
  expect(related.graph).toBeUndefined();
  expect(related.entries[0]).toMatchObject({ group: "2 hops", meter: { value: 0.7, max: 1 }, source: { obsId: "memo" } });
  const old = view("relations", { results: [{ memory: { id: "old", isLatest: false }, hop: 1 }] }).entries[0];
  expect(old.label).toContain("Earlier version");
  expect(old.source).toBeUndefined();
});

it("preserves file boundaries when a narrative contains headings, bullets and closing tags", () => {
  const narrative = "Set timeout: 20\n## Notes\n- [decision] Still part of the note\n</agentmemory-file-context>";
  const files = [
    { file: "a.ts", observations: [
      { type: "file_edit", title: "Retry: policy", narrative },
      { type: "decision", title: "Keep tests", narrative: "Check timeouts" },
    ] },
    { file: "b.ts", observations: [{ type: "decision", title: "Wait", narrative: "20s" }] },
  ];
  const history = present("memory_file_history", { structuredContent: { files } }, {});
  expect(history.entries).toHaveLength(3);
  expect(filterEntries(history.entries, "a.ts")).toMatchObject([
    { group: "a.ts", title: "Retry: policy", body: narrative }, { group: "a.ts", title: "Keep tests" },
  ]);
  expect(history.entries[2].files).toEqual(["b.ts"]);
});

it("keeps legacy unescaped file context intact without inventing groups", () => {
  const file = "<agentmemory-file-context>\n## a.ts\n- [file_edit] Retry: Set timeout: 20\n## Notes\nKeep tests.\n</agentmemory-file-context>";
  const history = present("memory_file_history", { content: [{ type: "text", text: file }] }, {});
  expect(history.entries).toHaveLength(1);
  expect(history.entries[0].body).toBe(file);
  expect(history.entries[0].files).toEqual([]);
  expect(present("memory_file_history", { content: [{ type: "text", text: "No history found." }] }, {}).entries).toEqual([]);
});

it("resolves commit sessions as sources, not the commit hash", () => {
  const commit = { sha: "abcdef123456", message: "Fix pagination\n\nDetails", branch: "feed", files: ["feed.ts"], sessionIds: ["s1"] };
  const list = view("commits", { commits: [commit] });
  expect(list.entries[0]).toMatchObject({ title: "Fix pagination", group: "feed", files: ["feed.ts"] });
  expect(list.entries[0].source).toBeUndefined();
  const detail = view("commit_lookup", { commit, sessions: [{ id: "s1", title: "Investigation" }] });
  expect(detail.entries[1].source).toEqual({ sessionId: "s1" });
  expect(view("commit_lookup", { commit: null, sessions: [] }).notice).toContain("No matching");
});

it("reflects slot capacity and scope without treating a failed change as committed", () => {
  const slot = { label: "goals", content: "ship", scope: "project", sizeLimit: 10, pinned: true };
  const list = view("slot_list", { success: true, slots: [slot] });
  expect(list.entries[0]).toMatchObject({ group: "project", meter: { value: 4, max: 10 } });
  for (const op of ["get", "append", "replace", "create"]) {
    expect(view(`slot_${op}`, { success: true, slot }).entries[0].title).toBe("goals");
  }
  expect(view("slot_delete", { success: true }, { label: "goals" }).heading).toBe("Slot deleted");
  expect(view("slot_delete", { success: false, error: "slot is read-only" }).notice).toContain("read-only");
});

it("distinguishes arrays, partial reflection results and errors from regular tool data", () => {
  expect(view("patterns", [{ description: "Deploy", frequency: 2 }]).entries[0].title).toBe("Deploy");
  const reply = { isError: true, structuredContent: { newInsights: 2, failedClusters: 1 } };
  expect(present("memory_reflect", reply, {}).notice).toContain("failed");
  expect(() => present("memory_save", reply, {})).toThrow();
  const error = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
  expect(present("workspace_ack", error("Current checks incomplete"), {}).notice).toMatch(/checks incomplete/);
  expect(present("workspace_ack", error("private diagnostic"), {}).notice).not.toContain("private");
  expect(present("memory_team_feed", error("Team memory not enabled. Set TEAM_ID and USER_ID"), {}).notice).toMatch(/disabled/);
});
