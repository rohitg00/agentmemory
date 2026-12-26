import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

describe("bundled MCP bridge entrypoint", () => {
  it("answers initialize when the plugin directory is reached through a symlink", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "agentmemory-linked-plugin-"));
    try {
      const linked = join(sandbox, "plugin link");
      symlinkSync(resolve(__dirname, "../plugin"), linked, "junction");
      const output = execFileSync(process.execPath, [join(linked, "scripts/plugin-bridge.mjs")], {
        input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) + "\n",
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, AGENTMEMORY_URL: "http://127.0.0.1:1", AGENTMEMORY_SECRET: "" },
      });
      expect(JSON.parse(output)).toMatchObject({ id: 1, result: { serverInfo: { name: "agentmemory" } } });
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("tells the host to reload each failed list once the daemon is ready", async () => {
    let ready = false;
    const daemon = createServer((req, res) => {
      const kind = req.url!.split("/").pop()!;
      res.writeHead(ready ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ [kind]: [] }));
    }).listen(0, "127.0.0.1");
    await once(daemon, "listening");
    const bridge = spawn(process.execPath, [resolve(__dirname, "../plugin/scripts/plugin-bridge.mjs")], {
      env: { ...process.env, AGENTMEMORY_URL: `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`, AGENTMEMORY_SECRET: "" },
    });
    try {
      const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
      const next = async () => JSON.parse((await lines.next()).value);
      const send = (id: number, method: string) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method }) + "\n");

      send(1, "tools/list");
      send(2, "prompts/list");
      send(3, "resources/list");
      expect(await next()).toMatchObject({ id: 1, error: { code: -32603 } });
      expect(await next()).toMatchObject({ id: 2, error: { code: -32603 } });
      expect(await next()).toMatchObject({ id: 3, error: { code: -32603 } });
      ready = true;
      // Templates share the resources endpoint, but the host still needs the failed resource list.
      send(4, "resources/templates/list");
      expect(await next()).toEqual({ jsonrpc: "2.0", id: 4, result: { resourceTemplates: [] } });
      expect(await next()).toEqual({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      expect(await next()).toEqual({ jsonrpc: "2.0", method: "notifications/prompts/list_changed" });
      expect(await next()).toEqual({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
      send(5, "tools/list");
      expect(await next()).toEqual({ jsonrpc: "2.0", id: 5, result: { tools: [] } });
    } finally {
      bridge.kill();
      daemon.close();
    }
  });
});
