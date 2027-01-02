import { expect, it } from "vitest";
import { EvidenceIndex } from "../src/functions/evidence.js";
import { present } from "../src/mcp/app/present.js";
import { expansion, filterEntries, type Fields } from "../src/mcp/app/results.js";
import { workspace } from "../src/mcp/app/workspace.js";
import { workspaceTools } from "../src/mcp/workspace-tools.js";

const hidden = "PRIVATE_WORKSPACE_VALUE";
const input = { project: hidden, team: hidden, token: hidden, query: hidden, content: hidden, receipt: hidden };
const id = `job_${"a".repeat(64)}`;
const record = {
  id: `evt_${"b".repeat(64)}`, session: "review", author: "alice", fingerprint: hidden,
  summary: "Release notes", createdAt: "2026-01-01T00:00:00Z",
  messages: [
    { role: "user", content: "Launch Quartz", timestamp: 0 },
    { role: "assistant", content: "On Friday", timestamp: 1000 },
    { role: "user", content: "Undated" },
  ],
};
const snapshot = {
  id, author: hidden, content: hidden, requirements: [hidden], revision: 2, step: 1, attempt: 3,
  leaseUntil: 5_000, expiresAt: 10_000,
  checkpoint: {
    revision: 2, step: 1, savedAt: 1_000, worker: hidden, progress: hidden, next: hidden,
    checks: [{ name: hidden, evidence: hidden, passed: true }, { name: "other", evidence: hidden, passed: false }],
  },
};

function view(name: keyof typeof workspace, data: Fields) {
  const result = workspace[name](data, input);
  expect(JSON.stringify(result)).not.toContain(hidden);
  for (const item of result.entries) {
    expect(item).not.toHaveProperty("source");
    expect(item).not.toHaveProperty("expandable");
    expect(expansion(item, input)).toBeUndefined();
  }
  return result;
}

it("covers the workspace registry and rejects errors even alongside apparent successes", () => {
  expect(Object.keys(workspace).sort()).toEqual(workspaceTools().map(tool => tool.name).sort());
  for (const name of Object.keys(workspace) as (keyof typeof workspace)[]) {
    const result = view(name, {
      error: hidden, id, state: "completed", replay: true, job: snapshot, step: 2, revision: 1, leaseUntil: 500,
      record, records: [record], results: [{ content: hidden }],
    });
    expect(result).toMatchObject({ heading: "Workspace request failed", entries: [] });
    for (const data of [{}, { items: [snapshot] }, { plainText: hidden }]) {
      expect(view(name, data)).toMatchObject({ heading: "Workspace result unavailable", entries: [] });
    }
  }
  expect(view("workspace_ack", { error: "Current checks incomplete" }).notice).toMatch(/checks incomplete/);
  expect(view("workspace_status", { id, state: hidden }).entries).toEqual([]);
});

it("explains stale workspace steer revisions without exposing unknown errors", () => {
  const failedSteer = (reason: string) => present("workspace_steer", {
    isError: true, content: [{ type: "text", text: reason }],
  }, {});
  expect(failedSteer("Stale instructions")).toMatchObject({
    heading: "Workspace request failed", entries: [],
    notice: "Job instructions changed, or the job is no longer open. Check the job status before trying again.",
  });
  expect(failedSteer(hidden).notice).toBe("The outcome could not be confirmed.");
});

it("keeps evidence grouped by writer and session, preserving dates, offsets and local filters", () => {
  const index = new EvidenceIndex([record, { ...record, id: "another", author: "bob" }]);
  const results = index.search("Quartz", 10, false).map(hit => ({
    ...hit, token: hidden, source: { obsId: hidden }, expandable: true, files: [hidden],
  }));
  const search = view("workspace_search", { indexedSessions: index.indexedSessions, results });
  expect(search).toMatchObject({ initial: "list", noun: "passage", metrics: [{ label: "Indexed sessions", value: 2 }] });
  expect(search.entries.map(item => item.group).sort()).toEqual(["alice · review", "bob · review"]);
  expect(filterEntries(search.entries, "alice")).toMatchObject([{ title: "Launch Quartz", time: 0 }]);
  expect(search.entries[0].body).toContain("offsets 0–13");
  expect(search.entries[0].body).toContain("Release notes");
  expect(view("workspace_search", { results: [], indexedSessions: 0 }).notice).toMatch(/No matching/);
});

it("distinguishes a superseded record from a window around an exact passage", () => {
  const batch = view("workspace_get", { record, supersededBy: hidden });
  expect(batch).toMatchObject({ initial: "list", noun: "message" });
  expect(batch.notice).toMatch(/supersedes/);
  expect(batch.entries.map(item => item.time)).toEqual([0, 1000, undefined]);
  const window = new EvidenceIndex([record]).window(record.id, { message: 1, start: 0, before: 0, after: 1 });
  const around = view("workspace_get", { window });
  expect(around.initial).toBe("list");
  expect(around.notice).toMatch(/Earlier/);
  expect(around.entries).toMatchObject([
    { anchor: true, title: "On Friday", group: "assistant", time: 1000 },
    { anchor: false, title: "Undated", group: "user" },
  ]);
});

it("shows only evidence text and aggregate export counts, never raw records", () => {
  const messages = [{ role: "user", content: `Release <private>${hidden}</private> token=${hidden}` }];
  expect(view("workspace_get", { record: { ...record, messages } }).entries[0].title).toContain("Release");
  const historical = { ...record, author: hidden, session: hidden, summary: hidden, messages, supersededBy: hidden };
  const inventory = view("workspace_export", { records: [record, historical] });
  expect(inventory.metrics).toEqual([{ label: "Records", value: 2 }, { label: "Messages", value: 4 }]);
  expect(inventory.entries).toMatchObject([
    { title: "Current records", body: "3 messages", meter: { value: 1, max: 2 } },
    { title: "Superseded records", body: "1 message", meter: { value: 1, max: 2 } },
  ]);
  expect(JSON.stringify(inventory)).not.toMatch(/alice|Quartz|review|Release notes/);
  expect(view("workspace_export", { records: [] }).notice).toMatch(/No records/);
});

it("distinguishes committed writes, replays and empty polls", () => {
  expect(view("workspace_save", { id: record.id, replay: false }).entries[0].title).toBe("Record saved");
  expect(view("workspace_save", { id: record.id, replay: true }).entries[0].title).toMatch(/already saved/);
  expect(view("workspace_forget", { id: record.id }).entries[0].title).toBe("Record forgotten");
  expect(view("workspace_claim", { job: null })).toMatchObject({ entries: [], notice: "No job is due." });
  expect(view("workspace_check", { job: null }).heading).toMatch(/unavailable/);
  expect(view("workspace_schedule", { id, state: "due", replay: false }).entries[0].title).toBe("Job due");
  expect(view("workspace_schedule", { id, state: "expired", replay: true }).entries[0])
    .toMatchObject({ title: "Job expired", label: "Replay" });
  for (const [name, state] of [["workspace_ack", "completed"], ["workspace_cancel", "cancelled"]] as const) {
    expect(view(name, { id, state }).entries[0].title).toBe(`Job ${state}`);
    expect(view(name, { id, replay: true }).entries[0].title).toBe(`Job already ${state}`);
    expect(view(name, { id }).entries).toEqual([]);
  }
});

it("shows only lease timing and numeric progress, excluding stale checks after steering", () => {
  const claim = view("workspace_claim", { job: { ...snapshot, receipt: hidden } });
  expect(claim.entries[0]).toMatchObject({ title: "Job claimed", meter: { value: 1, max: 2 } });
  expect(claim.entries[0].body).toContain("Lease until: 1970-01-01T00:00:05.000Z");
  expect(claim.entries[0].body).toContain("Deadline: 1970-01-01T00:00:10.000Z");
  expect(claim.metrics?.map(metric => metric.value)).toEqual([2, 1, 3]);
  const check = view("workspace_check", { job: { ...snapshot, revision: 3 } });
  expect(check.entries[0].meter).toBeUndefined();
  expect(check.notice).toMatch(/different revision/);
  expect(view("workspace_renew", { id, leaseUntil: 8000 }).entries[0].body).toContain("00:00:08");
  expect(view("workspace_steer", { id, revision: 3, expiresAt: 10000 }).metrics).toEqual([{ label: "Revision", value: 3 }]);
  expect(view("workspace_checkpoint", { id, step: 2 }).metrics).toEqual([{ label: "Step", value: 2 }]);
});

it("uses status attempts and the server’s state even after the deadline", () => {
  const status = view("workspace_status", {
    id, state: "cancelled", runAt: 0, expiresAt: 10000, cancelledAt: 1000, attempts: 0, revision: 1, step: 0,
  });
  expect(status.entries[0].title).toBe("Job cancelled");
  expect(status.entries[0].body).toContain("Run at: 1970-01-01T00:00:00.000Z");
  expect(status.entries[0].body).toContain("Cancelled: 1970-01-01T00:00:01.000Z");
  expect(status.metrics?.map(metric => metric.value)).toEqual([1, 0, 0]);
});
