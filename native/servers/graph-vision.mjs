import assert from "node:assert/strict";
import { registerWorker } from "iii-sdk";
import { client } from "./http.mjs";

// The disposable engine runs the real HTTP, MCP, storage and ranking paths.
// Only CLIP inference is replaced, with orthogonal vectors for two images.
export async function checkVision(server, routes, tool) {
  const { api } = client(server, routes);
  const embed = (imageRef, status = 200, owner = {}) => api("/vision-embed", { imageRef, ...owner }, status);
  const search = (args, status = 200) => api("/vision-search", args, status);
  const root = server.root + "/.agentmemory/images/";
  const [red, blue, gone] = ["a", "b", "c"].map(c => root + c.repeat(64) + ".png");
  await search({}, 400);
  await search({ queryText: "red", topK: 0 }, 400);
  await search({ queryText: "one", queryImageRef: blue }, 400);
  await search({ queryImageBase64: "file:///etc/passwd" }, 400);
  await search({ queryText: "no model" }, 503);
  await embed(root + "../out.png", 400);
  await embed(blue, 400);
  const worker = registerWorker(server.engineUrl, {
    namespace: server.namespace, workerName: "clip-fixture", enableMetricsReporting: false, otel: { enabled: false },
  });
  const reference = (key, value) => worker.trigger({
    function_id: "state::set", payload: { scope: "mem:image-refs", key, value }, timeoutMs: 5000,
  });
  try {
    worker.registerFunction("mem::embed::clip", async ({ text, imageRef, imageBase64 }) => {
      if (imageRef === gone) await reference(gone, 0);
      const vector = Array(text === "short" ? 384 : 512).fill(0);
      if (text !== "zero") vector[+(imageRef === blue || text === "blue" || imageBase64 === "AQID")] = 1;
      return { model: text === "other" ? "wrong-model" : "clip-vit-base-patch32-v1", vector };
    });
    for (const ref of [red, blue, gone]) await reference(ref, 1);
    for (const text of ["short", "zero", "other"]) await search({ queryText: text }, 503);
    await embed(gone, 400);
    const first = { sessionId: "first-photo" };
    const second = { sessionId: "second-photo" };
    for (const owner of [first, second]) {
      await api("/session/start", { ...owner, project: "vision", cwd: "/tmp/vision" });
    }
    await embed(blue, 400, { ...first, observationId: "missing" });
    assert.deepEqual(await embed(red, 200, first), { success: true, imageRef: red, dimensions: 512 });
    await embed(red, 200, second);
    await embed(blue, 200, second);
    const byText = await tool("memory_vision_search", { queryText: "blue", topK: 1, limit: 2 });
    assert.equal(byText.total, 2);
    assert.deepEqual(byText.results.map(r => [r.imageRef, r.score, r.sessionId]), [[blue, 1, second.sessionId]]);
    const byRef = await search({ queryImageRef: blue, ...first });
    assert.equal(byRef.total, 1);
    assert.deepEqual(byRef.results.map(r => [r.imageRef, r.score, r.sessionId]), [[red, 0, first.sessionId]]);
    const bytes = await search({ queryImageBase64: "data:image/png;base64,AQID" });
    assert.deepEqual(bytes.results.map(r => r.imageRef), [blue, red]);
    await reference(blue, 0);
    await search({ queryImageRef: blue }, 400);
    assert.deepEqual((await search({ queryText: "blue" })).results.map(r => r.imageRef), [red]);
    await reference(red, 0);
    assert.equal((await search({ queryText: "red" })).total, 0);
    for (const owner of [first, second]) await api("/session/end", { ...owner, project: "vision" });
  } finally {
    await worker.shutdown();
  }
}
