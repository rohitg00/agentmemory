import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { importTimeoutMs, postLongImport } from "../src/cli/import-timeout.js";

describe("import-jsonl client timeout", () => {
  it.each([
    [undefined, 120_000], ["", 120_000], ["  ", 120_000],
    ["1", 1], [" 300000 ", 300_000], ["00150", 150], ["2147483647", 2_147_483_647],
  ] as const)("uses the default or a whole millisecond value for %j", (input, expected) => {
    const warn = vi.fn();
    expect(importTimeoutMs(input, warn)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["0", "-10", "300_000", "300ms", "1.5", "1e4", "0xFF", "2147483648", "9".repeat(400), "200\nprivate"])(
    "warns and falls back for %j without echoing the input",
    (input) => {
      const warn = vi.fn();
      expect(importTimeoutMs(input, warn)).toBe(120_000);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("AGENTMEMORY_IMPORT_TIMEOUT_MS"));
      expect(warn.mock.calls[0][0]).not.toContain("private");
    },
  );
});

describe("long JSONL imports", () => {
  it.each(["headers", "body", "ok", "redirect"] as const)("respects the caller's deadline and destination (%s)", async mode => {
    const stop = new AbortController();
    const requests: { path?: string; body: string }[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ path: req.url, body });
      if (mode === "redirect") res.writeHead(307, { location: "/elsewhere" }).end();
      else if (mode === "ok") res.end(JSON.stringify({ imported: 1 }));
      else {
        if (mode === "body") res.write("{");
        setImmediate(() => stop.abort());
      }
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port");
      const send = async () => {
        const result = await postLongImport(`http://127.0.0.1:${address.port}`, { "content-type": "application/json" }, { path: "δοκιμή" }, stop.signal);
        return { status: result.status, ok: result.ok, text: await result.text() };
      };
      if (mode === "ok") expect(await send()).toEqual({ status: 200, ok: true, text: '{"imported":1}' });
      else if (mode === "redirect") expect(await send()).toMatchObject({ status: 307, ok: false });
      else await expect(send()).rejects.toThrow();
      expect(requests).toEqual([{ path: "/agentmemory/replay/import-jsonl", body: JSON.stringify({ path: "δοκιμή" }) }]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
