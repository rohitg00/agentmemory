import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openclawPlugin from "../integrations/openclaw/plugin.mjs";
import { assertSecureTransport as checkPi } from "../integrations/pi/security.ts";
import { assertSecureTransport as checkOmp } from "../integrations/omp/security.ts";
import { requireConnection } from "../integrations/cursor/_env.mjs";

type OpenClawHandler = (event: Record<string, unknown>) => Promise<unknown>;

function registerOpenClaw(baseUrl: string) {
  const handlers = new Map<string, OpenClawHandler>();
  const warn = vi.fn();
  openclawPlugin.register({
    pluginConfig: { base_url: baseUrl },
    logger: { warn },
    on(event: string, handler: OpenClawHandler) {
      handlers.set(event, handler);
    },
  });
  return { handlers, warn };
}

const allowed = [
  "http://127.0.0.1:3111", "http://127.2.3.4:3111", "http://[::1]:3111",
  "http://localhost:3111", "https://memory.example",
];
const refused = [
  "http://memory.example", "http://localhost.example", "http://127.0.0.1.example",
  "http://192.168.1.50", "http://10.0.0.42", "http://[::2]", "http://0.0.0.0",
];

describe("native agent transports", () => {
  beforeEach(() => {
    vi.stubEnv("AGENTMEMORY_SECRET", "synthetic");
    vi.stubEnv("AGENTMEMORY_REQUIRE_HTTPS", undefined);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ results: [] })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(allowed)("permits %s and refuses redirects", async url => {
    vi.stubEnv("AGENTMEMORY_URL", url);
    checkPi(url);
    checkOmp(url);
    expect(requireConnection().url).toBe(url);
    const { handlers, warn } = registerOpenClaw(url);
    await handlers.get("before_prompt_build")!({ prompt: "recall auth work", sessionId: "s", cwd: "/project" });
    expect(warn).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining(url), expect.objectContaining({
      redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer synthetic" }),
    }));
  });

  it.each(refused)("blocks %s before registering or making requests", url => {
    vi.stubEnv("AGENTMEMORY_URL", url);
    for (const secret of [undefined, "synthetic"]) {
      vi.stubEnv("AGENTMEMORY_SECRET", secret);
      for (const setting of [undefined, "0", "1"]) {
        vi.stubEnv("AGENTMEMORY_REQUIRE_HTTPS", setting);
        expect(() => checkPi(url)).toThrow("HTTPS");
        expect(() => checkOmp(url)).toThrow("HTTPS");
        expect(() => requireConnection()).toThrow("HTTPS");
        expect(() => registerOpenClaw(url)).toThrow("remote connections require HTTPS");
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("validates the OpenClaw environment override before reading a named credential", () => {
    vi.stubEnv("AGENTMEMORY_URL", "http://memory.example/sensitive-path");
    const on = vi.fn();
    expect(() => openclawPlugin.register({ pluginConfig: { secret_env: "CUSTOM_TOKEN" }, on, logger: {} }))
      .toThrow(/^agentmemory: remote connections require HTTPS[^/]+$/);
    expect(on).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
