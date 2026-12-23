import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

const env: Record<string, string | undefined> = {};
const fileKeys = new Set<string>();
vi.mock("../src/config.js", () => ({
  getEnvVar: (key: string) => env[key],
  isEnvFileValue: (key: string) => fileKeys.has(key),
}));

import { applyOutboundProxy, fetchBypassingAppliedProxy } from "../src/outbound-proxy.js";

const ENGINE = "ws://iii-engine:49134";
const nativeSetter = (http as unknown as { setGlobalProxyFromEnv?: unknown }).setGlobalProxyFromEnv;

describe("applyOutboundProxy", () => {
  let warnings: string[];
  const warn = (message: string) => warnings.push(message);

  beforeEach(() => {
    for (const key of Object.keys(env)) delete env[key];
    fileKeys.clear();
    warnings = [];
  });

  it("does nothing without a proxy variable", () => {
    const setProxy = vi.fn();
    expect(applyOutboundProxy(ENGINE, { setProxy, warn })).toBeUndefined();
    expect(setProxy).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("passes the proxy on and keeps loopback and the engine host direct", () => {
    env["HTTPS_PROXY"] = "http://proxy:8080";
    env["NO_PROXY"] = ".corp.example";
    const setProxy = vi.fn();
    applyOutboundProxy(ENGINE, { setProxy, warn });
    expect(setProxy).toHaveBeenCalledWith({
      HTTPS_PROXY: "http://proxy:8080",
      NO_PROXY: ".corp.example,localhost,127.0.0.1,::1,[::1],iii-engine",
    });
  });

  it("reads lowercase variables", () => {
    env["http_proxy"] = "http://proxy:8080";
    env["no_proxy"] = "a.example";
    const setProxy = vi.fn();
    applyOutboundProxy("not a url", { setProxy, warn });
    expect(setProxy).toHaveBeenCalledWith({
      HTTP_PROXY: "http://proxy:8080",
      NO_PROXY: "a.example,localhost,127.0.0.1,::1,[::1]",
    });
  });

  it("warns when this Node cannot apply a proxy at runtime", () => {
    env["HTTPS_PROXY"] = "http://user:secret@proxy:8080";
    applyOutboundProxy(ENGINE, { setProxy: null, warn });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("NODE_USE_ENV_PROXY=1");
    expect(warnings[0]).not.toContain("secret");
  });

  it("warns on a Node too old to know NODE_USE_ENV_PROXY", () => {
    env["HTTPS_PROXY"] = "http://proxy:8080";
    env["NODE_USE_ENV_PROXY"] = "1";
    applyOutboundProxy(ENGINE, { setProxy: null, nodeReadsProxyFlag: false, warn });
    expect(warnings).toHaveLength(1);
  });

  it("stays quiet on an older Node that already applies the proxy", () => {
    env["HTTPS_PROXY"] = "http://proxy:8080";
    env["NODE_USE_ENV_PROXY"] = "1";
    applyOutboundProxy(ENGINE, { setProxy: null, nodeReadsProxyFlag: true, warn });
    expect(warnings).toEqual([]);
  });

  it("warns when NODE_USE_ENV_PROXY comes from the env file, too late for Node", () => {
    env["HTTPS_PROXY"] = "http://proxy:8080";
    env["NODE_USE_ENV_PROXY"] = "1";
    fileKeys.add("NODE_USE_ENV_PROXY");
    applyOutboundProxy(ENGINE, { setProxy: null, warn });
    expect(warnings).toHaveLength(1);
  });

  it("keeps a lone NO_PROXY wildcard as the whole value", () => {
    env["HTTPS_PROXY"] = "http://proxy:8080";
    env["NO_PROXY"] = "*";
    const setProxy = vi.fn();
    applyOutboundProxy(ENGINE, { setProxy, warn });
    expect(setProxy).toHaveBeenCalledWith({ HTTPS_PROXY: "http://proxy:8080", NO_PROXY: "*" });
  });

  it("prefers a launch variable over an env file variable in the other case", () => {
    env["HTTPS_PROXY"] = "http://launch:8080";
    env["https_proxy"] = "http://stale:8080";
    env["NO_PROXY"] = "launch.example";
    env["no_proxy"] = "stale.example";
    fileKeys.add("https_proxy").add("no_proxy");
    const setProxy = vi.fn();
    applyOutboundProxy("not a url", { setProxy, warn });
    expect(setProxy).toHaveBeenCalledWith({
      HTTPS_PROXY: "http://launch:8080",
      NO_PROXY: "launch.example,localhost,127.0.0.1,::1,[::1]",
    });
  });

  it("keeps a provider on another loopback address direct", () => {
    env["HTTP_PROXY"] = "http://proxy:8080";
    env["OPENAI_BASE_URL"] = "http://127.0.0.2:11434/v1";
    env["ANTHROPIC_BASE_URL"] = "https://api.anthropic.com";
    env["MINIMAX_BASE_URL"] = "http://0.0.0.0:8000";
    const setProxy = vi.fn();
    applyOutboundProxy("not a url", { setProxy, warn });
    expect(setProxy.mock.calls[0][0].NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1],127.0.0.2,0.0.0.0");
  });

  it("warns when only the NODE_USE_ENV_PROXY flag reached Node at startup", () => {
    env["NODE_USE_ENV_PROXY"] = "1";
    env["HTTPS_PROXY"] = "http://proxy:8080";
    fileKeys.add("HTTPS_PROXY");
    applyOutboundProxy(ENGINE, { setProxy: null, warn });
    expect(warnings).toHaveLength(1);
  });

  it("warns about an unusable proxy URL without printing it", () => {
    env["HTTPS_PROXY"] = "http://user:secret@";
    const setProxy = () => {
      throw new Error(`Invalid URL: ${env["HTTPS_PROXY"]}`);
    };
    expect(applyOutboundProxy(ENGINE, { setProxy, warn })).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("secret");
  });

  describe.skipIf(!nativeSetter)("with Node's own proxy support", () => {
    let proxy: http.Server;
    let local: http.Server;
    let restore: (() => void) | undefined;
    let tunnels: string[];

    beforeEach(async () => {
      tunnels = [];
      proxy = http.createServer();
      proxy.on("connect", (req, socket) => {
        tunnels.push(req.url ?? "");
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      });
      local = http.createServer((_req, res) => res.end("direct"));
      await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
      await new Promise<void>((done) => local.listen(0, "127.0.0.1", done));
      env["HTTPS_PROXY"] = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      env["HTTP_PROXY"] = env["HTTPS_PROXY"];
    });

    afterEach(() => {
      restore?.();
      proxy.close();
      local.close();
    });

    it("keeps mesh-style requests off the proxy it turned on", async () => {
      restore = applyOutboundProxy(ENGINE, { warn });
      await expect(fetchBypassingAppliedProxy("http://peer.invalid:8123/", {})).rejects.toThrow();
      await expect(fetchBypassingAppliedProxy("https://peer.invalid/", {})).rejects.toThrow();
      expect(tunnels).toEqual([]);
    });

    it("sends method, headers and body on the direct path and reads the reply", async () => {
      restore = applyOutboundProxy(ENGINE, { warn });
      local.removeAllListeners("request");
      local.on("request", (req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization, body }));
        });
      });
      const response = await fetchBypassingAppliedProxy(`http://127.0.0.1:${(local.address() as AddressInfo).port}/`, {
        method: "POST",
        headers: { Authorization: "Bearer t" },
        body: "héllo",
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ method: "POST", auth: "Bearer t", body: "héllo" });
    });

    it.each([204, 205, 304, 600, 999])("settles on a peer that answers %i", async (status) => {
      restore = applyOutboundProxy(ENGINE, { warn });
      local.removeAllListeners("request");
      local.on("request", (_req, res) => {
        res.writeHead(status);
        res.end();
      });
      const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}/`;
      const outcome = await fetchBypassingAppliedProxy(url, {}).then((response) => response.status, () => "rejected");
      expect(outcome).toBe(status === 204 || status === 205 ? status : "rejected");
    });

    it("refuses redirects and honors the abort signal on the direct path", async () => {
      restore = applyOutboundProxy(ENGINE, { warn });
      const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}/`;
      local.removeAllListeners("request");
      local.on("request", (_req, res) => {
        res.writeHead(302, { location: "http://elsewhere.invalid/" });
        res.end();
      });
      await expect(fetchBypassingAppliedProxy(url, { redirect: "error" })).rejects.toThrow("redirect");
      local.removeAllListeners("request");
      local.on("request", () => {});
      await expect(fetchBypassingAppliedProxy(url, { signal: AbortSignal.timeout(100) })).rejects.toThrow();
      local.closeAllConnections();
    });

    it("sends external requests to the proxy and local ones direct", async () => {
      restore = applyOutboundProxy(ENGINE, { warn });
      await expect(fetch("https://llm.invalid/v1")).rejects.toThrow();
      const response = await fetch(`http://127.0.0.1:${(local.address() as AddressInfo).port}/`);
      expect(await response.text()).toBe("direct");
      expect(tunnels).toEqual(["llm.invalid:443"]);
    });
  });
});
