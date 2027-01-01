import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { withServer } from "./compose.mjs";
import { client } from "./http.mjs";

await withServer("node-reference", async server => {
  const { api } = client(server);
  const project = "cuda-test";
  // Exceed the native scoring threshold. A tiny fixture only exercises embedding.
  const count = 1025;
  let first;
  for (let i = 0; i < count; i++) {
    const content = i ? `Database backup partition ${i} calibration${i} well${i * 41}` : "A puppy is asleep on the sofa.";
    const { memory } = await api("/remember", { project, content }, 201);
    first ??= memory.id;
  }
  async function search(query) {
    const reply = await api("/search", { query, project, targetLayer: "memory", format: "compact", limit: 3 });
    return reply.results.map(row => row.obsId);
  }
  const query = "dog sleeping atop couch";
  async function waitForIndex(ready) {
    const deadline = Date.now() + 60000;
    let index;
    do {
      index = (await api("/status")).index;
      if (ready(index)) return index;
      if (index.vectorBackfillState === "paused") break;
      await sleep(200);
    } while (Date.now() < deadline);
    assert.fail(JSON.stringify(index));
  }
  const before = await waitForIndex(index => index.vectorDocuments === count);
  assert.equal(before.vectorBackend, "cuda");
  assert.equal((await search(query))[0], first);
  const after = (await api("/status")).index;
  assert(after.cudaScoredRows - before.cudaScoredRows >= count);
  await server.stopEmbeddings();
  assert.deepEqual(await search(query), []);
  assert.equal((await search("puppy"))[0], first);
  const { memory } = await api("/remember", { project, content: "The kitten is playing with yarn." }, 201);
  // The daemon starts iii before the operator can join the encoder.
  await server.restart();
  await waitForIndex(index => index.pendingVectorBackfill > 0);
  assert.equal((await search("kitten"))[0], memory.id);
  await server.startEmbeddings();
  await waitForIndex(index => index.vectorDocuments === count + 1 && index.pendingVectorBackfill === 0);
  assert.equal((await search("cat chasing string"))[0], memory.id);
  console.log(JSON.stringify({ cuda: server.cudaInfo, rows: count, lexicalFallback: true, lateEncoder: true }));
}, { cuda: true });
