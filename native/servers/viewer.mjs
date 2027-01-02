import assert from "node:assert/strict";
import { client } from "./http.mjs";
import { seedState } from "./versions.mjs";

// Read whole events even when the transport splits a frame or returns several.
async function* changes(body) {
  let buffer = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const frames = buffer.split("\n\n");
    buffer = frames.pop();
    for (const frame of frames) {
      if (frame.startsWith(":")) continue;
      assert.match(frame, /^event: counts\.changed$/m);
      const data = JSON.parse(frame.match(/^data: (.+)$/m)[1]);
      assert.equal(data.type, "counts.changed");
      assert.equal(data.id, frame.match(/^id: (.+)$/m)[1]);
      assert.deepEqual(Object.keys(data.data), ["counts"]);
      yield data.data.counts;
    }
  }
  assert.fail("Live viewer stream ended early");
}

export async function checkLiveCounts(server, expected, onConnected) {
  const { api } = client(server);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(server.base + "/viewer/events", {
      headers: { authorization: "Bearer " + server.secret }, signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^text\/event-stream/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const stream = changes(res.body);
    const first = (await stream.next()).value;
    assert.equal(first.observations, expected.observations);
    assert.equal(first.memories, expected.memories);
    await onConnected?.();
    const project = "live-counts";
    const { memory } = await api("/remember", { project, content: "Live viewer receipt" }, 201);
    assert.equal((await stream.next()).value.memories, first.memories + 1);
    await api("/forget", { project, memoryId: memory.id });
    assert.equal((await stream.next()).value.memories, first.memories);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function checkViewerShell(server) {
  const { api, request } = client(server);
  const shell = () => request("GET", "/viewer", undefined, "invalid");
  const page = await shell();
  assert.equal(page.status, 200);
  assert(!page.text.includes(server.secret));
  assert(!page.text.includes("__AGENTMEMORY_VIEWER_NONCE__"));
  const policy = page.headers.get("content-security-policy");
  assert.match(policy, /connect-src 'self';/);
  const nonce = policy.match(/script-src 'nonce-([^']+)'/)[1];
  assert(page.text.includes('<script nonce="' + nonce + '">'));
  assert(!(await shell()).text.includes(nonce));
  assert.match((await request("GET", "/viewer?asset=icon", undefined, "invalid")).text, /^<svg/);
  for (const path of ["/viewer/snapshot", "/viewer/events", "/memories"]) {
    assert.equal((await request("GET", path, undefined, "invalid")).status, 401);
  }
  const project = "viewer-facets";
  for (const content of ["First receipt", "Second receipt"]) await api("/remember", { project, content }, 201);
  const first = await api("/memories?latest=true&limit=1&facets=true");
  assert.deepEqual(first.facets.projects, [{ value: project, count: 2 }]);
  const second = await api("/memories?latest=true&limit=1&cursor=" + encodeURIComponent(first.nextCursor));
  assert.notEqual(first.memories[0].id, second.memories[0].id);
  assert.equal(second.nextCursor, null);
  assert(!Object.hasOwn(second, "facets"));
  await api("/memories?cursor=not-a-cursor", undefined, 400);
  assert.deepEqual((await api("/sessions?limit=100&facets=true")).facets.projects, []);

  // A bad stored policy must only fail the request, including during a live stream.
  await seedState(server, [["mem:native:config", { id: "eviction", staleSessionDays: 100001 }]]);
  const rejectPolicy = async () => {
    const { status } = await request("POST", "/evict", { dryRun: true });
    assert([400, 503].includes(status), "Unexpected eviction response " + status);
  };
  await rejectPolicy();
  await checkLiveCounts(server, { memories: 2, observations: 0 }, rejectPolicy);
  await seedState(server, [["mem:native:config", { id: "eviction" }]]);
  await api("/evict", { dryRun: true });
}
