import { describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createPluginBridge } from "../src/mcp/plugin-bridge.js";

function bridgeEnv(port: number) {
  return {
    AGENTMEMORY_URL: `http://127.0.0.1:${port}`,
    AGENTMEMORY_CREDENTIAL_MODE: "explicit",
    AGENTMEMORY_CALL_TIMEOUT_MS: "30000",
  };
}

function spawnBridge(port: number) {
  return spawn(process.execPath, [resolve(__dirname, "../plugin/scripts/plugin-bridge.mjs")], {
    env: bridgeEnv(port),
  });
}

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
        env: bridgeEnv(1),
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
    const bridge = spawnBridge((daemon.address() as AddressInfo).port);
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
      const recovered = [await next(), await next(), await next(), await next()];
      expect(recovered).toEqual(expect.arrayContaining([
        { jsonrpc: "2.0", id: 4, result: { resourceTemplates: [] } },
        { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
        { jsonrpc: "2.0", method: "notifications/prompts/list_changed" },
        { jsonrpc: "2.0", method: "notifications/resources/list_changed" },
      ]));
      send(5, "tools/list");
      expect(await next()).toEqual({ jsonrpc: "2.0", id: 5, result: { tools: [] } });
    } finally {
      bridge.kill();
      daemon.close();
    }
  });

  it("retries malformed lists until usable and never replays a tool call", async () => {
    vi.useFakeTimers();
    vi.stubEnv("AGENTMEMORY_URL", "http://127.0.0.1:1");
    vi.stubEnv("AGENTMEMORY_CREDENTIAL_MODE", "explicit");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", undefined);
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET", undefined);
    let ready = false;
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const kind = url.split("/").pop()!;
      requests.push(kind);
      if (kind === "call") return new Response(null, { status: 503 });
      if (ready) return Response.json({ [kind]: [] });
      if (kind === "tools") {
        return Response.json(requests.filter((k) => k === "tools").length === 1
          ? { error: "starting" }
          : { tools: [{ name: "missing_schema" }] });
      }
      return Response.json({ resources: [{ name: "missing uri" }] });
    });
    try {
      const notify = vi.fn();
      // The first Node 20 releases have AbortSignal.timeout but no AbortSignal.any.
      vi.stubGlobal("AbortSignal", { timeout: AbortSignal.timeout.bind(AbortSignal) });
      const bridge = createPluginBridge(notify, new AbortController().signal);
      await expect(bridge("resources/list", {})).rejects.toThrow("invalid resources");
      await expect(bridge("resources/templates/list", {})).rejects.toThrow("invalid resources");
      await expect(bridge("tools/list", {})).rejects.toThrow("invalid tools");
      expect(await bridge("tools/call", { name: "memory_save" })).toMatchObject({ isError: true });
      await vi.advanceTimersByTimeAsync(1000);
      expect(notify).not.toHaveBeenCalled();
      ready = true;
      await vi.advanceTimersByTimeAsync(2000);
      expect(notify.mock.calls.flat().sort()).toEqual([
        "notifications/resources/list_changed", "notifications/tools/list_changed",
      ]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(requests.filter((kind) => kind === "call")).toHaveLength(1);
      expect(requests.filter((kind) => kind === "resources")).toHaveLength(4);
      expect(requests.filter((kind) => kind === "tools")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("recovers other lists during a stalled response and exits on stdin EOF", async () => {
    let ready = false;
    let stalled = false;
    const daemon = createServer((req, res) => {
      if (!ready) return res.writeHead(404).end();
      if (req.url?.endsWith("/tools")) {
        stalled = true;
        res.write('{"tools":');
        return;
      }
      res.end('{"prompts":[]}');
    }).listen(0, "127.0.0.1");
    await once(daemon, "listening");
    const bridge = spawnBridge((daemon.address() as AddressInfo).port);
    try {
      const messages: unknown[] = [];
      createInterface({ input: bridge.stdout }).on("line", (line) => messages.push(JSON.parse(line)));
      for (const [id, method] of ["tools/list", "prompts/list"].entries()) {
        bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method }) + "\n");
      }
      await vi.waitFor(() => expect(messages).toHaveLength(2), { timeout: 2000 });
      ready = true;
      await vi.waitFor(() => expect(stalled).toBe(true), { timeout: 3000 });
      await vi.waitFor(() => expect(messages).toContainEqual({
        jsonrpc: "2.0", method: "notifications/prompts/list_changed",
      }));
      bridge.stdin.end();
      await vi.waitFor(() => expect(bridge.exitCode).toBe(0), { timeout: 2000 });
    } finally {
      bridge.kill();
      daemon.closeAllConnections();
      daemon.close();
    }
  }, 10000);
});
