import assert from "node:assert/strict";
import { startSandbox } from "./sandbox.js";
import type { Memory, Signal } from "../../src/types.js";
import { VERSION } from "../../src/version.js";

const project = "demo/atlas";
const agentId = "cloud-builder";
const timestamp = "2026-01-01T00:00:00Z";
const target: Memory = {
  id: "mem_handoff", project, agentId, type: "fact", title: "Design history",
  content: "Initial discussion. ".repeat(300) + "The cascade review is due on Friday.",
  concepts: [], files: [], sessionIds: [], strength: 7, version: 1, isLatest: true,
  createdAt: timestamp, updatedAt: timestamp,
};
const noise = Array.from({ length: 1100 }, (_, index) => ({
  ...target, id: "mem_noise_" + index, agentId: "scheduler", project: "demo/other",
  title: "cascade review", content: "cascade review",
}));

interface Response {
  results: Array<{ obsId?: string; agentId?: string; observation?: { id: string; narrative: string } }>;
  text?: string;
  tokens_used?: number;
}

async function main(): Promise<void> {
  const sandbox = await startSandbox();
  try {
    const mcp = async <T = Response>(name: string, args: object): Promise<T> => {
      const wire = await sandbox.request<{ content: Array<{ text: string }> }>("/mcp/call", { name, arguments: args });
      return JSON.parse(wire.content[0].text);
    };
    await sandbox.request("/import", { exportData: {
      version: VERSION, exportedAt: timestamp, sessions: [], observations: {}, memories: [...noise, target], summaries: [],
    } });
    const request = { query: "cascade review", targetLayer: "memory", limit: 3 };
    for (const path of ["/search", "/smart-search"]) {
      const ids = async (scope: object) => {
        const response = await sandbox.request<Response>(path, { ...request, ...scope });
        return response.results.map((row) => row.obsId ?? row.observation?.id);
      };
      const mixed = await ids({});
      assert.equal(mixed.length, 3);
      assert.ok(!mixed.includes(target.id));
      for (const scope of [{ project }, { agentId }, { project, agentId }]) {
        assert.deepEqual(await ids(scope), [target.id]);
      }
      console.log("pass", path, "project, owner and combined scope under load");
    }

    const note = "Runtime constraints. ".repeat(170) + "Quartz handoff: Green rooms.";
    const schedule = "Server maintenance. ".repeat(170) + "Quartz handoff: Tuesday 10am.";
    await mcp("memory_save", { content: note, project, agentId: "developer" });
    await sandbox.request("/remember", { content: schedule, project, agentId: "scheduler" });
    await sandbox.request("/remember", { content: "Quartz handoff: unrelated.", project: "demo/other", agentId });
    const args = {
      query: "quartz handoff", format: "narrative", targetLayer: "memory", agentId: "*",
      project, limit: 2, token_budget: 400,
    };
    const recall = async () => {
      const response = await mcp("memory_recall", args);
      assert.deepEqual(response, await sandbox.request("/search", args));
      assert.deepEqual(response.results.map((row) => row.agentId).sort(), ["developer", "scheduler"]);
      assert.ok(response.tokens_used && response.tokens_used <= args.token_budget);
      assert.ok(response.text?.includes("Green rooms") && response.text.includes("Tuesday 10am"));
      assert.ok(!JSON.stringify(response).includes("unrelated"));
      return response;
    };
    const shared = await recall();
    const compact = await mcp("memory_smart_search", {
      project, agentId: "developer", query: args.query, targetLayer: "memory",
    });
    assert.deepEqual(compact.results.map((row) => row.agentId), ["developer"]);
    const expandIds = shared.results.map((row) => row.obsId).join(",");
    const expanded = await mcp("memory_smart_search", { project, agentId: "developer", expandIds });
    assert.deepEqual(expanded.results.map((row) => row.observation?.narrative), [note]);
    console.log("pass cross-agent excerpts and owner-filtered expansion");
    const source = shared.results.find((row) => row.agentId === "developer")?.obsId;
    assert.ok(source);
    await mcp("memory_signal_send", { from: "developer", to: "scheduler", type: "handoff", content: source });
    await sandbox.restart();
    const unread = (recipient: string) => mcp<{ signals: Signal[] }>("memory_signal_read", {
      agentId: recipient, unreadOnly: "true",
    });
    assert.deepEqual((await unread("other")).signals, []);
    const pending = (await unread("scheduler")).signals;
    assert.deepEqual(pending.map((s) => [s.from, s.type, s.content]), [["developer", "handoff", source]]);
    const resumed = await mcp("memory_smart_search", {
      project, agentId: "developer", targetLayer: "memory", expandIds: pending[0].content,
    });
    assert.equal(resumed.results[0]?.observation?.narrative, note);
    assert.deepEqual((await unread("scheduler")).signals, []);
    console.log("pass targeted handoff and source recovery after restart");
    await recall();
    const after = await mcp("memory_recall", { ...request, agentId, project });
    assert.deepEqual(after.results.map((row) => row.observation?.id), [target.id]);
    console.log("pass scoped recall after restart");
  } finally {
    await sandbox.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
