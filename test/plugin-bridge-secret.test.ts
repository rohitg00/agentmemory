import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPluginBridge } from "../src/mcp/plugin-bridge.js";

const local = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(),
  homedir: () => local.home,
}));

beforeEach(() => {
  local.home = mkdtempSync(join(tmpdir(), "agentmemory-bridge-secret-"));
  mkdirSync(join(local.home, ".agentmemory"));
  vi.stubEnv("AGENTMEMORY_URL", "http://127.0.0.1:3111");
  vi.stubEnv("AGENTMEMORY_SECRET", "");
  vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Response('{"tools":[]}')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(local.home, { recursive: true, force: true });
});

function store(name: string, value: string) {
  writeFileSync(join(local.home, ".agentmemory", name), value, { mode: 0o600 });
}

function authorization() {
  return (vi.mocked(fetch).mock.lastCall?.[1]?.headers as Record<string, string>).authorization;
}

describe("plugin bridge uses the daemon's local credential resolution", () => {
  it("pins localhost. to loopback while preserving the configured hostname", async () => {
    store("secret", "generated-test-secret\n");
    const requests: Array<{ url: string | undefined; host: string | undefined; authorization: string | undefined }> = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        requests.push({ url: req.url, host: req.headers.host, authorization: req.headers.authorization });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"tools":[]}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      vi.stubEnv("AGENTMEMORY_URL", `http://LOCALHOST.:${port}/prefix`);
      await createPluginBridge()("tools/list", {});
      expect(requests).toEqual([{
        url: "/prefix/agentmemory/mcp/tools",
        host: `localhost.:${port}`,
        authorization: "Bearer generated-test-secret",
      }]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reads the generated credential without an MCP environment override", async () => {
    store("secret", "generated-test-secret\n");
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBe("Bearer generated-test-secret");
  });

  it("prefers the local .env credential over the generated file", async () => {
    store("secret", "generated-test-secret\n");
    store(".env", 'AGENTMEMORY_SECRET="configured-test-secret"\n');
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBe("Bearer configured-test-secret");
  });

  it("prefers an explicit host credential over local files", async () => {
    store("secret", "generated-test-secret\n");
    store(".env", "AGENTMEMORY_SECRET=configured-test-secret\n");
    vi.stubEnv("AGENTMEMORY_SECRET", "explicit-test-secret");
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBe("Bearer explicit-test-secret");
  });

  it("picks up a credential created or rotated after the bridge starts", async () => {
    const bridge = createPluginBridge();
    store("secret", "first-test-secret\n");
    await bridge("tools/list", {});
    expect(authorization()).toBe("Bearer first-test-secret");
    store("secret", "rotated-test-secret\n");
    await bridge("tools/list", {});
    expect(authorization()).toBe("Bearer rotated-test-secret");
  });

  it.each(["https://memory.example", "http://localhost.example", "http://127.0.0.1.example"])(
    "never forwards local credential files to a remote URL: %s", async (url) => {
      store("secret", "generated-test-secret\n");
      store(".env", "AGENTMEMORY_SECRET=configured-test-secret\n");
      vi.stubEnv("AGENTMEMORY_URL", url);
      vi.stubEnv("AGENTMEMORY_SECRET", "${AGENTMEMORY_SECRET}");
      await createPluginBridge()("tools/list", {});
      expect(authorization()).toBeUndefined();
    },
  );
});

function requestedUrl() {
  return String(vi.mocked(fetch).mock.lastCall?.[0]);
}

describe("plugin bridge reads Claude Code plugin settings", () => {
  it("prefers the plugin URL and secret settings over the environment", async () => {
    vi.stubEnv("AGENTMEMORY_URL", "https://env.example");
    vi.stubEnv("AGENTMEMORY_SECRET", "env-test-secret");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", "https://chosen.example");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET", "chosen-test-secret");
    await createPluginBridge()("tools/list", {});
    expect(requestedUrl()).toBe("https://chosen.example/agentmemory/mcp/tools");
    expect(authorization()).toBe("Bearer chosen-test-secret");
  });

  it("falls back to AGENTMEMORY_URL when the URL setting is empty", async () => {
    vi.stubEnv("AGENTMEMORY_URL", "https://env.example");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", "");
    await createPluginBridge()("tools/list", {});
    expect(requestedUrl()).toBe("https://env.example/agentmemory/mcp/tools");
  });

  it("uses http://localhost:3111 when both URL sources are empty", async () => {
    vi.stubEnv("AGENTMEMORY_URL", "");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", "");
    await createPluginBridge()("tools/list", {});
    expect(requestedUrl()).toBe("http://localhost:3111/agentmemory/mcp/tools");
  });

  it("does not send the environment secret when the secret setting is empty", async () => {
    vi.stubEnv("AGENTMEMORY_URL", "https://env.example");
    vi.stubEnv("AGENTMEMORY_SECRET", "env-test-secret");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET", "");
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBeUndefined();
  });

  it("still reads the local secret for a loopback URL when the secret setting is empty", async () => {
    store("secret", "generated-test-secret\n");
    vi.stubEnv("AGENTMEMORY_SECRET", "env-test-secret");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET", "");
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBe("Bearer generated-test-secret");
  });

  it("ignores unsubstituted placeholders in the plugin settings", async () => {
    vi.stubEnv("AGENTMEMORY_URL", "https://env.example");
    vi.stubEnv("AGENTMEMORY_SECRET", "env-test-secret");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", "${user_config.agentmemory_url}");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET", "${user_config.agentmemory_secret}");
    await createPluginBridge()("tools/list", {});
    expect(requestedUrl()).toBe("https://env.example/agentmemory/mcp/tools");
    expect(authorization()).toBeUndefined();
  });
});

describe("plugin bridge call timeout", () => {
  it("uses the shared MCP call timeout instead of a fixed 15 s", async () => {
    vi.stubEnv("AGENTMEMORY_CALL_TIMEOUT_MS", "");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_CALL_TIMEOUT_MS", "");
    vi.stubEnv("AGENTMEMORY_ENV_FILE", "");
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await createPluginBridge()("tools/list", {});
      expect(timeout).toHaveBeenLastCalledWith(190_000);
      vi.stubEnv("AGENTMEMORY_CALL_TIMEOUT_MS", "600000");
      await createPluginBridge()("tools/list", {});
      expect(timeout).toHaveBeenLastCalledWith(600_000);
    } finally {
      timeout.mockRestore();
    }
  });
});
