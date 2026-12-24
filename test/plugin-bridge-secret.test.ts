import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDataDir } from "../src/cli-data-dir.js";
import { createPluginBridge } from "../src/mcp/plugin-bridge.js";
import { resetHandleForTests, resolveHandle } from "../src/mcp/rest-proxy.js";
import { resolveHookEndpoint } from "../src/hooks/_endpoint.js";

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
  for (const key of [
    "AGENTMEMORY_ENV_FILE", "AGENTMEMORY_DATA_DIR", "AGENTMEMORY_CREDENTIAL_MODE",
    "AGENTMEMORY_FORCE_PROXY", "CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", "CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET",
  ]) vi.stubEnv(key, undefined);
  vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Response('{"tools":[]}')));
});

afterEach(() => {
  resetHandleForTests();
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

  it.each(["https://memory.example", "https://localhost.example", "https://127.0.0.1.example"])(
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

describe("personal clients share the daemon URL and credential", () => {
  const url = "http://127.0.0.1:14321";
  const file = `export AGENTMEMORY_URL="${url}/" # local\nAGENTMEMORY_SECRET=test-configured\n`;

  beforeEach(() => {
    vi.stubEnv("AGENTMEMORY_URL", "");
    store(".env", file);
  });

  it.each(["", "${AGENTMEMORY_URL:-}", undefined])("uses the local config when the host passes %j", async (value) => {
    vi.stubEnv("HOME", undefined);
    vi.stubEnv("AGENTMEMORY_URL", value);
    expect(resolveHookEndpoint()).toMatchObject({ url: url + "/", secret: "test-configured" });
    const handle = await resolveHandle();
    expect(requestedUrl()).toBe(`${url}/agentmemory/livez`);
    expect(authorization()).toBe("Bearer test-configured");
    if (handle.mode !== "proxy") throw new Error("expected proxy mode");
    await handle.call("/agentmemory/sessions");
    expect(requestedUrl()).toBe(`${url}/agentmemory/sessions`);
    expect(authorization()).toBe("Bearer test-configured");
    await createPluginBridge()("tools/list", {});
    expect(requestedUrl()).toBe(`${url}/agentmemory/mcp/tools`);
    expect(authorization()).toBe("Bearer test-configured");
  });

  it("reads the selected env file on rotation and refuses to reuse a stale proxy", async () => {
    vi.stubEnv("AGENTMEMORY_ENV_FILE", join(local.home, ".agentmemory", "custom.env"));
    vi.stubEnv("AGENTMEMORY_FORCE_PROXY", "1");
    const old = "http://localhost:15432";
    store("custom.env", `AGENTMEMORY_URL=${old}\nAGENTMEMORY_SECRET=test-first\n`);
    const bridge = createPluginBridge();
    const handle = await resolveHandle();
    if (handle.mode !== "proxy") throw new Error("expected proxy mode");
    await bridge("tools/list", {});
    expect(requestedUrl()).toBe(`${old}/agentmemory/mcp/tools`);
    expect(authorization()).toBe("Bearer test-first");
    store("custom.env", file);
    await expect(handle.call("/agentmemory/sessions")).rejects.toThrow(/endpoint changed/i);
    expect(fetch).toHaveBeenCalledTimes(1);
    await bridge("tools/list", {});
    expect(requestedUrl()).toBe(`${url}/agentmemory/mcp/tools`);
    expect(authorization()).toBe("Bearer test-configured");
    expect(await resolveHandle()).toMatchObject({ baseUrl: url });
  });

  it.each(["inherited", ""])("scopes unpaired credentials to the default daemon (%s)", async (secret) => {
    vi.stubEnv("AGENTMEMORY_SECRET", secret);
    store("secret", "generated-test-secret\n");
    store(".env", `AGENTMEMORY_URL=${url}\n`);
    expect(resolveHookEndpoint().secret).toBe("");
    await resolveHandle();
    expect(authorization()).toBeUndefined();
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBeUndefined();
    store(".env", file);
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBe("Bearer test-configured");
    store(".env", "AGENTMEMORY_URL=http://localhost:3111/\n");
    expect(resolveHookEndpoint().secret).toBe(secret || "generated-test-secret");
  });

  it("uses the generated secret only at the registered live Compose address", async () => {
    const state = { kind: "compose", restPort: 14321, namespace: "agentmemory-14321", composePid: process.pid };
    store("engine-state.json", JSON.stringify(state));
    store("secret", "generated-test-secret\n");
    vi.stubEnv("AGENTMEMORY_SECRET", "inherited");
    for (const other of ["http://[::1]:14321", "http://127.0.0.1:14322", url + "/other", "https://127.0.0.1:14321"]) {
      store(".env", `AGENTMEMORY_URL=${other}\n`);
      expect(resolveHookEndpoint().secret).toBe("");
    }
    store(".env", `AGENTMEMORY_URL=${url}/\n`);
    await resolveHandle();
    expect(authorization()).toBe("Bearer generated-test-secret");
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBe("Bearer generated-test-secret");
    store("engine-state.json", JSON.stringify({ ...state, composePid: 0 }));
    expect(resolveHookEndpoint().secret).toBe("");
    store("engine-state.json", JSON.stringify({ ...state, namespace: "other" }));
    expect(resolveHookEndpoint().secret).toBe("");
  });

  it("checks only the live instance matching a discovered Compose port", async () => {
    vi.stubEnv("AGENTMEMORY_SECRET", "inherited");
    vi.stubEnv("APPDATA", join(local.home, "AppData", "Roaming"));
    vi.stubEnv("XDG_DATA_HOME", join(local.home, "xdg"));
    const state = { kind: "compose", restPort: 3211, namespace: "agentmemory-3211", composePid: process.pid };
    store("engine-state.json", JSON.stringify({ ...state, restPort: 3111, namespace: "agentmemory-3111" }));
    store("secret", "generated-test-secret\n");
    store(".env", "AGENTMEMORY_URL=http://127.0.0.1:3211\n");
    const writeState = (instance: number, metadata: typeof state) => {
      const { dataDir } = resolveDataDir({ args: ["--instance", String(instance)] });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, "engine-state.json"), JSON.stringify(metadata));
    };
    writeState(2, state);
    expect(resolveHookEndpoint().secret).toBe("");
    writeState(1, state);
    expect(resolveHookEndpoint().secret).toBe("generated-test-secret");
    await resolveHandle();
    expect(authorization()).toBe("Bearer generated-test-secret");
    const bridge = createPluginBridge();
    await bridge("tools/list", {});
    expect(authorization()).toBe("Bearer generated-test-secret");
    const { AgentmemoryCapturePlugin } = await import("../plugin/opencode/agentmemory-capture.ts");
    const hooks = await AgentmemoryCapturePlugin({ worktree: local.home } as never);
    const start = (id: string) => hooks.event?.({
      event: { type: "session.created", properties: { info: { id } } },
    } as never);
    await start("live");
    expect(new Headers(vi.mocked(fetch).mock.lastCall?.[1]?.headers).get("authorization")).toBe("Bearer generated-test-secret");
    writeState(1, { ...state, namespace: "other" });
    await bridge("tools/list", {});
    expect(authorization()).toBeUndefined();
    await start("invalid");
    expect(new Headers(vi.mocked(fetch).mock.lastCall?.[1]?.headers).get("authorization")).toBeNull();
  });

  it("keeps a file credential paired to its own endpoint", async () => {
    vi.stubEnv("AGENTMEMORY_URL", "http://127.0.0.1:14322");
    expect(resolveHookEndpoint().secret).toBe("");
    await resolveHandle();
    expect(authorization()).toBeUndefined();
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBeUndefined();
    vi.stubEnv("AGENTMEMORY_SECRET", "test-host");
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", url);
    await createPluginBridge()("tools/list", {});
    expect(authorization()).toBe("Bearer test-configured");
  });

  it("bypasses local URL and secret discovery in explicit mode", async () => {
    vi.stubEnv("AGENTMEMORY_CREDENTIAL_MODE", "explicit");
    expect(await resolveHandle()).toMatchObject({ baseUrl: "http://localhost:3111" });
    expect(authorization()).toBeUndefined();
    await createPluginBridge()("tools/list", {});
    expect(requestedUrl()).toBe("http://localhost:3111/agentmemory/mcp/tools");
    expect(authorization()).toBeUndefined();
  });

  it("requires explicit MCP host opt-in to a remote file URL, even with force proxy", async () => {
    const remote = "https://memory.example";
    store(".env", `AGENTMEMORY_URL=${remote}\nAGENTMEMORY_SECRET=test-file\n`);
    vi.stubEnv("AGENTMEMORY_SECRET", "test-host");
    vi.stubEnv("AGENTMEMORY_FORCE_PROXY", "1");
    expect(resolveHookEndpoint()).toMatchObject({ url: remote, blocked: false });
    await expect(resolveHandle()).rejects.toThrow(/AGENTMEMORY_URL.*MCP host/);
    expect(() => createPluginBridge()).toThrow(/AGENTMEMORY_URL.*MCP host/);
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv("AGENTMEMORY_URL", remote);
    vi.stubEnv("AGENTMEMORY_SECRET", "");
    await createPluginBridge()("tools/list", {});
    expect(requestedUrl()).toBe(`${remote}/agentmemory/mcp/tools`);
    expect(authorization()).toBeUndefined();
  });
});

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
