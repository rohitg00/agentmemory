import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecret as watcherSecret } from "../integrations/filesystem-watcher/watcher.mjs";
import { resolveSecret as openclawSecret } from "../integrations/openclaw/plugin.mjs";
import { resolveSecret as piSecret } from "../integrations/pi/security.ts";

const KEY = "AGENTMEMORY_SECRET";
const LOCAL = "http://127.0.0.1:3111";

type Resolver = (url: string, explicit?: string) => string;

const resolvers: Array<[string, Resolver]> = [
  ["filesystem watcher", watcherSecret as Resolver],
  ["openclaw", openclawSecret as Resolver],
  ["pi", piSecret],
];

// Match the cold-start allowance used by the Hermes preflight on shared Windows runners.
const PYTHON_TIMEOUT_MS = 15_000;
const python = (() => {
  try {
    return execFileSync("python3", ["-I", "-S", "-c", "import sys; print(sys.executable)"], {
      encoding: "utf8", timeout: PYTHON_TIMEOUT_MS,
    }).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
})();

function hermesCredentialState(home: string): { available: boolean; reason: string } {
  const script = [
    "import importlib.util, json, sys, types",
    "from pathlib import Path",
    "sys.modules['hermes_constants'] = types.SimpleNamespace(get_hermes_home=lambda: Path.home() / '.hermes')",
    "sys.modules['agent.secret_scope'] = None",
    "spec = importlib.util.spec_from_file_location('hermes_plugin', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "provider = mod.AgentMemoryProvider()",
    "print(json.dumps({'available': provider.is_available(), 'reason': provider.unavailable_reason()}))",
  ].join("\n");
  if (!python) throw new Error("python3 is unavailable");
  const result = spawnSync(python, ["-I", "-S", "-B", "-c", script, join(process.cwd(), "integrations", "hermes", "__init__.py")], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      HERMES_HOME: join(home, ".hermes"), AGENTMEMORY_SECRET: "process-secret-must-not-be-used",
    },
    encoding: "utf-8",
    timeout: PYTHON_TIMEOUT_MS,
  });
  if (result.status !== 0) throw new Error([result.error?.message, result.signal, result.stderr].filter(Boolean).join("\n"));
  return JSON.parse(result.stdout);
}

describe("client secret resolution", () => {
  let home: string;
  const saved = { home: process.env.HOME, profile: process.env.USERPROFILE, value: process.env[KEY] };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "am-client-secret-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env[KEY];
    vi.stubEnv("AGENTMEMORY_URL", undefined);
    vi.stubEnv("AGENTMEMORY_ENV_FILE", undefined);
    vi.stubEnv("AGENTMEMORY_CREDENTIAL_MODE", undefined);
    mkdirSync(join(home, ".agentmemory"), { recursive: true });
  });

  afterEach(() => {
    process.env.HOME = saved.home;
    if (saved.profile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = saved.profile;
    if (saved.value === undefined) delete process.env[KEY];
    else process.env[KEY] = saved.value;
    rmSync(home, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  function writeSecrets(envFile?: string) {
    writeFileSync(join(home, ".agentmemory", "secret"), "generated-secret\n");
    if (envFile !== undefined) writeFileSync(join(home, ".agentmemory", ".env"), envFile);
  }

  describe.each(resolvers)("%s", (_name, resolve) => {
    it("prefers the explicit secret", () => {
      writeSecrets('AGENTMEMORY_SECRET="from-env-file"\n');
      expect(resolve(LOCAL, "explicit-value")).toBe("explicit-value");
    });

    it("reads ~/.agentmemory/.env before the generated secret", () => {
      writeSecrets('AGENTMEMORY_SECRET="from-env-file"\n');
      expect(resolve(LOCAL)).toBe("from-env-file");
    });

    it("treats placeholders as unset", () => {
      writeSecrets("AGENTMEMORY_SECRET=${AGENTMEMORY_SECRET}\n");
      expect(resolve(LOCAL, "${AGENTMEMORY_SECRET}")).toBe("generated-secret");
    });

    it("reads stored files for every loopback address only", () => {
      writeSecrets();
      expect(resolve("http://127.0.0.2:3111")).toBe("generated-secret");
      expect(resolve("http://[::1]:3111")).toBe("generated-secret");
      expect(resolve("http://localhost:3111")).toBe("generated-secret");
      expect(resolve("https://memory.example.com")).toBe("");
      expect(resolve("http://localhost.example.com:3111")).toBe("");
    });
  });

  it("opencode plugin sends the secret from ~/.agentmemory/.env", async () => {
    writeSecrets('AGENTMEMORY_SECRET="from-env-file"\n');
    process.env[KEY] = "${AGENTMEMORY_SECRET}";
    const seen: Array<Record<string, string>> = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      seen.push((init?.headers || {}) as Record<string, string>);
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.resetModules();
    const mod = await import("../plugin/opencode/agentmemory-capture.ts");
    const hooks = await mod.AgentmemoryCapturePlugin({ worktree: home } as never);
    await hooks.event?.({ event: { type: "session.status", properties: { sessionID: "ses_x", status: { type: "busy" } } } } as never);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.Authorization).toBe("Bearer from-env-file");
  });

  async function captureOpenCode() {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal("fetch", fetch);
    const { AgentmemoryCapturePlugin } = await import("../plugin/opencode/agentmemory-capture.ts");
    const hooks = await AgentmemoryCapturePlugin({ worktree: home } as never);
    const start = (id: string) => hooks.event?.({
      event: { type: "session.created", properties: { info: { id } } },
    } as never);
    return { fetch, start, hooks };
  }

  it("OpenCode discards cached context from a previous daemon before the first prompt", async () => {
    writeSecrets("AGENTMEMORY_URL=http://localhost:4211\n");
    const { fetch, start, hooks } = await captureOpenCode();
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ context: "old context" }) });
    await start("moving");
    writeSecrets("AGENTMEMORY_URL=http://localhost:4212\n");
    fetch.mockResolvedValue({ ok: true, json: async () => ({ context: "new context" }) });
    const output = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "moving" } as never, output);
    expect(output.system).toContain("new context");
    expect(output.system).not.toContain("old context");
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("http://localhost:4212/agentmemory/context");
  });

  it("keeps file enrichment scoped to the OpenCode session project", async () => {
    vi.stubEnv("AGENTMEMORY_PROJECT_NAME", "current-repo");
    const { fetch, start, hooks } = await captureOpenCode();
    await start("files");
    await hooks.event?.({ event: { type: "file.edited", properties: { sessionID: "files", file: "index.ts" } } } as never);
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "files" } as never, { system: [] });
    const [url, init] = fetch.mock.calls.at(-1)!;
    expect(url).toMatch(/\/enrich$/);
    expect(JSON.parse(init.body)).toMatchObject({ project: "current-repo", files: ["index.ts"] });
  });

  it("OpenCode ignores an in-flight context response after the endpoint changes", async () => {
    writeSecrets("AGENTMEMORY_URL=http://localhost:4211\n");
    const { fetch, start, hooks } = await captureOpenCode();
    await start("in-flight");
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => {
        writeSecrets("AGENTMEMORY_URL=http://localhost:4212\n");
        return { context: "previous daemon" };
      },
    });
    const output = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "in-flight" } as never, output);
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("http://localhost:4211/agentmemory/context");
    expect(output.system).not.toContain("previous daemon");
    fetch.mockResolvedValue({ ok: true, json: async () => ({ context: "current daemon" }) });
    const next = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "in-flight" } as never, next);
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("http://localhost:4212/agentmemory/context");
    expect(next.system).toEqual(["current daemon"]);
  });

  it.each(["inherited", ""])("OpenCode keeps unpaired credentials off a discovered port (%s)", async (secret) => {
    writeSecrets("AGENTMEMORY_URL=http://localhost:4211\n");
    vi.stubEnv("AGENTMEMORY_SECRET", secret);
    const { fetch, start } = await captureOpenCode();
    await start("discovery");
    expect(fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it("OpenCode pairs the generated secret with the live Compose endpoint only", async () => {
    writeSecrets("AGENTMEMORY_URL=http://127.0.0.1:4211\n");
    writeFileSync(join(home, ".agentmemory", "engine-state.json"), JSON.stringify({
      kind: "compose", restPort: 4211, namespace: "agentmemory-4211", composePid: process.pid,
    }));
    vi.stubEnv("AGENTMEMORY_SECRET", "inherited");
    const { fetch, start } = await captureOpenCode();
    await start("active");
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer generated-secret");
    writeSecrets("AGENTMEMORY_URL=http://[::1]:4211\n");
    await start("other");
    expect(fetch.mock.calls.at(-1)?.[1].headers.Authorization).toBeUndefined();
  });

  it("keeps OpenCode writes on the session daemon and skips maintenance after a switch", async () => {
    writeSecrets("AGENTMEMORY_URL=http://localhost:4211\nAGENTMEMORY_SECRET=first\n");
    const { fetch, start, hooks } = await captureOpenCode();
    await start("active");
    writeSecrets("AGENTMEMORY_URL=http://localhost:4212\nAGENTMEMORY_SECRET=second\n");
    await hooks.event?.({ event: { type: "session.status", properties: {
      sessionID: "active", status: { type: "idle" },
    } } } as never);
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, ended: true }) });
    await hooks.event?.({ event: { type: "session.deleted", properties: { sessionID: "active" } } } as never);
    expect(fetch.mock.calls.map(([url, init]) => [url, init.headers.Authorization])).toEqual(
      ["session/start", "summarize", "observe", "session/end"].map(path =>
        ["http://localhost:4211/agentmemory/" + path, "Bearer first"]),
    );
    await start("new");
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("http://localhost:4212/agentmemory/session/start");
  });

  it("does not run maintenance when a session was not finalized", async () => {
    const { fetch, start, hooks } = await captureOpenCode();
    await start("missing");
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, ended: false, reason: "not_found" }) });
    await hooks.event?.({ event: { type: "session.deleted", properties: { sessionID: "missing" } } } as never);
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/session\/end$/);
  });

  it("OpenCode reads the configured loopback URL and secret together, including after rotation", async () => {
    const file = join(home, "agentmemory.env");
    vi.stubEnv("AGENTMEMORY_ENV_FILE", file);
    writeFileSync(file, 'export AGENTMEMORY_URL="http://127.0.0.1:5011/"\nAGENTMEMORY_SECRET=first\n');
    const { fetch, start } = await captureOpenCode();
    await start("first");
    writeFileSync(file, "AGENTMEMORY_URL=http://localhost:5012\nAGENTMEMORY_SECRET=second\n");
    await start("second");
    const starts = fetch.mock.calls.filter(([url]) => url.endsWith("/session/start"));
    expect(starts.map(([url, init]) => [url, init.headers.Authorization])).toEqual([
      ["http://127.0.0.1:5011/agentmemory/session/start", "Bearer first"],
      ["http://localhost:5012/agentmemory/session/start", "Bearer second"],
    ]);
  });

  it("OpenCode does not forward a file secret when the host overrides the port", async () => {
    writeSecrets("AGENTMEMORY_URL=http://localhost:4200\nAGENTMEMORY_SECRET=other-port\n");
    vi.stubEnv("AGENTMEMORY_URL", LOCAL);
    const { fetch, start } = await captureOpenCode();
    await start("override");
    expect(fetch.mock.calls[0][0]).toBe(LOCAL + "/agentmemory/session/start");
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer generated-secret");
  });

  it("OpenCode does not discover remote servers from the env file", async () => {
    writeSecrets("AGENTMEMORY_URL=https://memory.example.org\nAGENTMEMORY_SECRET=private\n");
    const { fetch, start } = await captureOpenCode();
    await start("remote");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.skipIf(!python)("hermes fails closed when scoped credential access is unavailable", () => {
    writeSecrets('AGENTMEMORY_SECRET="from-env-file"\n');
    const result = hermesCredentialState(home);
    expect(result.available).toBe(false);
    expect(result.reason).toContain("scoped credential access is unavailable");
    expect(result.reason).not.toMatch(/process-secret|from-env-file|generated-secret/);
  }, PYTHON_TIMEOUT_MS + 5_000);
});
