import assert from "node:assert/strict";

function stable({ profile, cached }) {
  assert.equal(cached, false);
  const { updatedAt, ...data } = profile;
  assert(Number.isFinite(Date.parse(updatedAt)));
  return data;
}

export async function checkProfile(api, rpc, tool) {
  const project = "north";
  const session = { sessionId: "bridge-north", project, cwd: "/tmp/profile" };
  const file = "src/bridge.ts";
  await api("/session/start", session);
  const saved = await api("/observe", {
    ...session, timestamp: new Date().toISOString(), eventId: "bridge-failure",
    hookType: "post_tool_failure", data: { tool_name: "Read", tool_input: { file_path: file } },
  }, 201);
  await api("/remember", { project, content: "Bridge uses a local cache.", concepts: ["bridge"] }, 201);
  const profile = stable(await api("/profile?project=north&refresh=true"));
  assert.equal(profile.project, project);
  assert(profile.totalObservations >= 2);
  assert(profile.topFiles.some(entry => entry.file === file && entry.frequency === 1));
  assert(profile.topFiles.some(entry => entry.file === "src/hello.ts" && entry.frequency === 1));
  assert(profile.topConcepts.some(entry => entry.concept === "bridge" && entry.frequency === 1));
  assert(profile.conventions.includes("TypeScript project"));
  assert(profile.commonErrors.includes("Read src/bridge.ts failed"));
  assert.deepEqual(stable(await tool("memory_profile", { project })), profile);
  await api("/profile", undefined, 400);
  assert.deepEqual(await api("/profile?project=unknown"), { profile: null, reason: "no_sessions" });

  const uri = "agentmemory://project/%6Eorth/profile";
  for (const result of [await api("/mcp/resources/read", { uri }), await rpc("resources/read", { uri })]) {
    const [item] = result.contents;
    assert.equal(item.uri, uri);
    assert.equal(item.mimeType, "application/json");
    assert.deepEqual(stable(JSON.parse(item.text)), profile);
  }

  const history = (path, options = {}) => api("/file-context", { project, files: [path], ...options });
  // The capture fixture passed through both worker restarts.
  const restored = await history("/tmp/north/src/hello.ts");
  assert.deepEqual(restored.files[0].observations.map(o => o.sessionId), ["capture"]);
  assert(!JSON.stringify(restored).includes("private payload"));
  assert(!JSON.stringify(restored).includes("fileCwd"));
  const found = await history(file);
  assert.match(found.context, /Read src\/bridge\.ts failed/);
  assert.equal(await tool("memory_file_history", { files: file }, { text: true }), found.context);
  for (const path of [file, "bridge.ts", "/tmp/profile/./src/bridge.ts", "file:///tmp/profile/src/bridge.ts"]) {
    const { files } = await history(path);
    assert.equal(files[0].file, path);
    assert.deepEqual(files[0].observations.map(o => o.obsId), [saved.observationId]);
  }
  const empty = { context: "", files: [] };
  assert.deepEqual(await history(file, { project: "south" }), empty);
  assert.deepEqual(await history(file, { sessionId: session.sessionId }), empty);
  assert.deepEqual(await history("/other/src/bridge.ts"), empty);
}
