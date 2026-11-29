import { describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fetchWithLoopbackPinning } from "../src/hooks/_endpoint.js";

vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  return {
    ...actual,
    lookup: (hostname: string, options: unknown, callback?: unknown) => {
      if (hostname === "localhost.") {
        const cb = (typeof options === "function" ? options : callback) as (
          error: NodeJS.ErrnoException | null,
          address: string,
          family: number,
        ) => void;
        const error = new Error("DNS unavailable") as NodeJS.ErrnoException;
        error.code = "ENOTFOUND";
        cb(error, "", 0);
        return;
      }
      return (actual.lookup as unknown as (...args: unknown[]) => void)(hostname, options, callback);
    },
  };
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("pinned loopback hook transport", () => {
  it("does not depend on a DNS answer for localhost.", async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    const port = await listen(server);
    try {
      const response = await fetchWithLoopbackPinning(`http://localhost.:${port}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");
    } finally {
      await close(server);
    }
  });

  it("accepts an empty 205 response without throwing outside the request promise", async () => {
    const server = createServer((req, res) => {
      res.writeHead(205);
      res.end();
    });
    const port = await listen(server);
    try {
      const response = await fetchWithLoopbackPinning(`http://localhost.:${port}/agentmemory/session/start`, {
        method: "POST",
        body: "{}",
      });
      expect(response.status).toBe(205);
      expect(await response.text()).toBe("");
    } finally {
      await close(server);
    }
  });

  it("follows same-origin redirects like native fetch", async () => {
    const requests: Array<{ url: string | undefined; method: string | undefined }> = [];
    const server = createServer((req, res) => {
      requests.push({ url: req.url, method: req.method });
      if (req.url === "/start") {
        res.writeHead(307, { location: "/final" });
        res.end();
        return;
      }
      if (req.url === "/final") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("done");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await listen(server);
    try {
      const response = await fetchWithLoopbackPinning(`http://localhost.:${port}/start`, {
        method: "POST",
        body: "{}",
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("done");
      expect(requests).toEqual([
        { url: "/start", method: "POST" },
        { url: "/final", method: "POST" },
      ]);
    } finally {
      await close(server);
    }
  });
});
