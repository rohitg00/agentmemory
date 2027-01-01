import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { client } from "./http.mjs";

export async function checkFiles(server, routes, tool) {
  const { api } = client(server, routes);
  const root = join(realpathSync(server.root), "files");
  const project = "native-files";
  const filePath = join(root, "NOTES.md");
  const vaultDir = join(root, "vault");
  const bridge = join(root, "MEMORY.md");
  const read = "/claude-bridge/read";
  const sync = "/claude-bridge/sync";
  const vault = "/obsidian/export";
  const compress = "/compress-file";
  await api(read, undefined, 404);
  await api(compress, { filePath }, 400);
  await api(vault, { vaultDir }, 400);
  mkdirSync(root, { mode: 0o700 });
  const original = "# Overview\n\n\nhttps://example.org\n\n~~~\nconst x = 1;\n\n\n~~~\n";
  writeFileSync(filePath, original, { mode: 0o600 });
  const graph = join(root, "graph.json");
  const fixture = JSON.stringify({
    nodes: [
      { id: "file", label: "OakBoard.ts", file_type: "code", content: "private sentinel" },
      { id: 2, label: "cutOakBoard", file_type: "code" },
    ],
    links: [
      { source: "file", target: 2, relation: "calls", confidence: "EXTRACTED" },
      { source: 2, target: "missing", relation: "calls" },
    ],
  });
  writeFileSync(graph, fixture, { mode: 0o600 });
  await server.restart();
  chmodSync(root, 0o755);
  await api(sync, {}, 404);
  assert(!existsSync(bridge));
  chmodSync(root, 0o700);
  await api(compress, { filePath: bridge }, 400);
  writeFileSync(filePath, original + "\n");
  await api(compress, { filePath }, 400);
  assert(!existsSync(join(root, "NOTES.original.md")));
  writeFileSync(filePath, original);
  const compressed = await api(compress, { filePath });
  assert.equal(compressed.success, true);
  assert.equal(compressed.originalChars, original.length);
  assert.equal(compressed.compressedChars, original.length - 1);
  assert.equal(readFileSync(filePath, "utf8"), original.replace("\n\n\n", "\n\n"));
  assert.equal(readFileSync(compressed.backupPath, "utf8"), original);
  writeFileSync(filePath, original);
  await api(compress, { filePath }, 400);
  unlinkSync(compressed.backupPath);
  assert.equal((await tool("memory_compress_file", { filePath })).compressedChars, original.length - 1);

  await api("/remember", { project, content: "Native project uses copper nails." }, 201);
  await api("/remember", { project: "off-limits", content: "Do not export the private sentinel." }, 201);
  await api("/lessons", { project, content: "Always check the wooden boards." }, 201);
  assert.equal((await api(read)).parsed, false);
  assert.equal((await api(sync, {})).changed, true);
  const markdown = readFileSync(bridge, "utf8");
  assert.match(markdown, /copper nails/);
  assert.doesNotMatch(markdown, /private sentinel/);
  const parsed = await api(read);
  assert.equal(parsed.content, markdown);
  assert.match(parsed.sections["Key Memories"], /copper nails/);
  assert.equal((await tool("memory_claude_bridge_sync", { direction: "read" })).content, markdown);
  assert.equal((await tool("memory_claude_bridge_sync", {})).changed, false);
  writeFileSync(bridge, "local edits");
  await api(sync, {}, 400);
  assert.equal(readFileSync(bridge, "utf8"), "local edits");
  unlinkSync(bridge);
  symlinkSync(filePath, bridge);
  await api(read, undefined, 400);
  await api(sync, {}, 400);
  await api(vault, { vaultDir: server.root }, 400);
  await api(vault, { vaultDir, types: "unrecognized" }, 400);
  await api(vault, { vaultDir, principles: true, project: "off-limits" }, 400);
  symlinkSync(server.root, vaultDir);
  await api(vault, { vaultDir }, 400);
  assert(!existsSync(join(server.root, "MOC.md")));
  unlinkSync(vaultDir);
  const result = await api(vault, { vaultDir });
  assert.equal(result.exported.memories, 1);
  assert.equal(result.exported.lessons, 1);
  assert.match(readFileSync(join(vaultDir, "MOC.md"), "utf8"), /\[\[memories-/);
  const text = readdirSync(vaultDir).map(name => readFileSync(join(vaultDir, name), "utf8")).join("\n");
  assert.match(text, /copper nails/);
  assert.doesNotMatch(text, /private sentinel/);
  const firstIndex = readFileSync(result.indexPath, "utf8");
  await api("/remember", { project, content: "Reserve spare boards." }, 201);
  const updated = await api(vault, { vaultDir });
  assert.match(updated.indexPath, /MOC-[a-f0-9]{32}\.md$/);
  assert.equal(readFileSync(result.indexPath, "utf8"), firstIndex);
  assert.equal(readFileSync(updated.indexPath, "utf8").match(/\[\[memories-/g).length, 2);
  assert.equal((await api(vault, { vaultDir })).indexPath, updated.indexPath);
  const options = { vaultDir, project, principles: true };
  const principles = await tool("memory_obsidian_export", options);
  assert.equal(principles.exported.principles, 1);
  const name = readdirSync(vaultDir).find(n => /^principles-[0-9a-f]{32}\.md$/.test(n));
  const file = join(vaultDir, name);
  assert.match(readFileSync(file, "utf8"), /wooden boards/);
  writeFileSync(file, "verified by hand");
  assert.equal((await api(vault, options)).preserved, 1);
  assert.equal(readFileSync(file, "utf8"), "verified by hand");

  const endpoint = "/graph/import-graphify";
  await api(endpoint, { path: filePath }, 400);
  await api(endpoint, { cwd: server.root }, 400);
  await api(endpoint, { project: "off-limits" }, 400);
  writeFileSync(graph, fixture + " ");
  await api(endpoint, {}, 400);
  writeFileSync(graph, fixture);
  const imported = await api(endpoint, { path: graph, project });
  assert.equal(imported.newNodes, 2);
  assert.equal(imported.newEdges, 1);
  assert.equal(imported.skippedEdges, 1);
  const repeated = await api(endpoint, { cwd: root });
  assert.equal(repeated.newEdges, 0);
  assert.equal(repeated.mergedNodes, 2);
  const query = { project, query: "oakboard" };
  const resultGraph = await api("/graph/query", query);
  assert.deepEqual(resultGraph.nodes.map(n => n.type).sort(), ["file", "function"]);
  assert.equal(resultGraph.edges.length, 1);
  assert.equal(resultGraph.edges[0].type, "uses");
  assert.doesNotMatch(JSON.stringify(resultGraph), /private sentinel/);
  assert.deepEqual((await api("/graph/query", { ...query, project: "off-limits" })).nodes, []);
  assert.deepEqual((await api("/graph/query", { ...query, agentId: "isolated" })).nodes, []);
}
