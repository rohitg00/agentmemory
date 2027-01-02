import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, withServer } from "./compose.mjs";
import { client } from "./http.mjs";

const binaries = process.argv.slice(2);
assert(binaries.length, "Pass at least one native server binary");
const { AGENTMEMORY_CUDA_PYTHON: python, AGENTMEMORY_CLIP_DIR, CUDA_VISIBLE_DEVICES } = process.env;
assert(python && isAbsolute(python), "Set AGENTMEMORY_CUDA_PYTHON to the venv Python executable");
assert(AGENTMEMORY_CLIP_DIR && isAbsolute(AGENTMEMORY_CLIP_DIR), "Set AGENTMEMORY_CLIP_DIR to a local CLIP snapshot");
const script = fileURLToPath(new URL("./embed_clip.py", import.meta.url));

async function check(server, binary, alternate) {
  const { api } = client(server);
  const { root } = server;
  const env = {
    HOME: root, TMPDIR: root, PATH: "/usr/local/bin:/usr/bin:/bin",
    AGENTMEMORY_III_URL: server.engineUrl, AGENTMEMORY_III_NAMESPACE: server.namespace,
    AGENTMEMORY_CLIP_DIR, CUDA_VISIBLE_DEVICES, HF_HUB_OFFLINE: "1", OTEL_ENABLED: "false",
  };
  const run = (...args) => execFileSync(python, ["-B", ...args], { cwd: root, env, encoding: "utf8", timeout: 15000 });
  const search = (query, status) => api("/vision-search", query, status);
  const clip = launch(root, env, python, ["-B", "-u", script, "--require-cuda"]);
  try {
    const device = await clip.announced("CLIP_READY");
    const fixtures = [];
    for (const color of ["red", "blue"]) {
      const source = join(root, color + ".png");
      run("-c", "from PIL import Image; import sys; Image.new('RGB', (224,224), sys.argv[1]).save(sys.argv[2])", color, source);
      const imageRef = run(script, "--register", source).trim();
      assert.equal(imageRef, run(script, "--register", source).trim());
      assert.deepEqual(await api("/vision-embed", { imageRef }), { success: true, dimensions: 512, imageRef });
      fixtures.push({ color, source, imageRef });
    }
    for (const [index, worker] of [binary, alternate].entries()) {
      if (!worker) continue;
      if (index) await server.restart(worker);
      const scores = {};
      for (const { color, source, imageRef } of fixtures) {
        const text = await search({ queryText: "a solid " + color + " square" });
        assert.equal(text.total, 2);
        assert.equal(text.results[0].imageRef, imageRef);
        scores[color] = text.results.map(row => row.score);
        assert(scores[color][0] > scores[color][1]);
        const bytes = readFileSync(source, "base64");
        for (const query of [{ queryImageRef: imageRef }, { queryImageBase64: "data:image/png;base64," + bytes }]) {
          const { results } = await search({ ...query, topK: 1 });
          assert.equal(results.length, 1);
          assert.equal(results[0].imageRef, imageRef);
          assert(results[0].score > 0.9999);
        }
      }
      console.log(JSON.stringify({ device, worker, restart: Boolean(index), scores }));
    }
    // A changed file must not be embedded under its former content address.
    writeFileSync(fixtures[0].imageRef, readFileSync(fixtures[1].source));
    await search({ queryImageRef: fixtures[0].imageRef }, 503);
    await search({ queryImageBase64: "AQID" }, 503);
  } finally {
    await clip.stop();
  }
  await search({ queryText: "blue" }, 503);
}

for (const [index, binary] of binaries.entries()) {
  const next = binaries.length > 1 ? binaries[(index + 1) % binaries.length] : undefined;
  await withServer(binary, server => check(server, binary, next), { clip: true });
}
