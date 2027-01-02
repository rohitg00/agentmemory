import assert from "node:assert/strict";
import { client } from "./http.mjs";

export function receipts(session) {
  // This is exactly the metadata the native workers retain between admission
  // and index publication. Never put raw answers or prompts into the inbox.
  return ["prompt_submit", "stop", "task_completed", "prompt_submit"].map((hookType, i) => {
    const id = "inbox-event-" + i;
    return ["mem:native:inbox", {
      id, startedAt: session.startedAt,
      payload: {
        project: session.project, agentId: session.agentId, sessionId: session.id, cwd: session.cwd,
        eventId: id, hookType, timestamp: "2027-01-01T00:00:00.000Z", data: {},
      },
    }];
  });
}

export async function checkCapture(server, routes) {
  const { api, request } = client(server, routes);
  const report = await request("GET", "/capture");
  assert.equal(report.headers.get("cache-control"), "no-store");
  const inbox = await api("/capture?limit=1");
  assert.equal(inbox.total, 4);
  assert.equal(inbox.items.length, 1);
  assert(!JSON.stringify(inbox).includes("payload"));
  await api("/compression", undefined, 400);
  await api("/capture/retry", {}, 400);
  const scope = { sessionId: "version-owner", project: "version-test" };
  assert.deepEqual((await api("/compression?project=foreign")).items, []);
  const plan = await api("/compression?sessionId=version-owner&limit=1");
  assert.equal(plan.dryRun, true);
  assert.equal(plan.items[0].eventId, inbox.items[0].eventId);
  assert.equal(plan.nextCursor, plan.items[0].eventId);
  const page = await api("/compression?sessionId=version-owner&cursor=" + plan.nextCursor);
  assert.equal(page.items.length, 3);
  await api("/compression/retry", { ...scope, cursor: "bad / cursor" }, 400);
  const first = await api("/compression/retry", { ...scope, limit: 1 });
  assert.equal(first.recovered, 1);
  assert.equal(first.scannedObservations, 2);
  assert.equal(first.nextCursor, plan.nextCursor);
  const second = await api("/compression/retry", { ...scope, limit: 1, cursor: first.nextCursor });
  assert.equal(second.recovered, 1);
  assert.equal(second.items[0].eventId, page.items[0].eventId);
  assert.equal(second.scannedObservations, 3);
  const retry = await api("/capture/retry", { eventId: page.items[1].eventId });
  assert.equal(retry.recovered, 1);
  assert.equal((await api("/capture/retry", { eventId: page.items[1].eventId })).matched, 0);
  const drain = await api("/capture/drain", {});
  assert.equal(drain.delivered, 1);
  assert.equal(drain.remaining, 0);
  assert.equal((await api("/capture")).capture.sinceStart.recovered, 4);
  const events = (await api("/observations?sessionId=version-owner")).observations;
  assert.equal(new Set(events.map(e => e.id)).size, 5);
  assert.equal((await api("/capture/drain", {})).delivered, 0);
}
