import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendSpool, drainSpool, sendOutcome, spoolSummary } from "../src/capture/spool.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const url = "http://127.0.0.1:4847";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function setup(dir: string) {
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
  vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS", "4");
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerRememberFunction(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never);
  const controller = registerCaptureFunctions(sdk as never, kv as never, { restPort: 4847, durableAfterMs: 0 });
  const post = (body: Record<string, unknown>) =>
    sdk.trigger("api::observe", { body, headers: {}, query_params: {} }) as Promise<{ status_code: number; body: unknown }>;
  return { sdk, kv, controller, post };
}

it.each(["hook", "daemon"])("does not restore a forgotten turn on first delivery from the %s spool", async route => {
  const dir = mkdtempSync(join(tmpdir(), "capture-forget-"));
  try {
    const { sdk, kv, controller, post } = setup(dir);
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: now - 2 * 3600_000 });
    const body = {
      hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
      timestamp: new Date().toISOString(), data: { turn_id: "t", prompt: "queued turn" },
    };
    const future = new Date(now + 3 * 3600_000).toISOString();
    expect(appendSpool(url, "evc_spooled", { ...body, spooledAt: future }, "large-turn", { dir }).spooled).toBe(true);
    await sdk.trigger("mem::forget", { sessionId: "s" });
    vi.useRealTimers();
    await controller.prune();

    const result = route === "hook"
      ? await drainSpool(url, async record => {
          const response = await post({ ...record.body, eventId: record.eventId });
          return sendOutcome(response.status_code, response.body);
        }, { dir })
      : (await controller.drainLocalSpool())[0];
    expect(result).toMatchObject({ rejected: 1, remaining: 0 });
    expect(spoolSummary(url, { dir })).toMatchObject({ records: 0, retained: 0 });
    expect(await post({ ...body, spooledAt: "invalid" })).toMatchObject({ status_code: 422 });
    expect(await kv.list(KV.captureCodexInbox)).toHaveLength(0);
    expect(await kv.list(KV.observations("s"))).toHaveLength(0);
    expect(await kv.list(KV.sessions)).toHaveLength(0);

    const fresh = { ...body, data: { turn_id: "new", prompt: "fresh turn" } };
    expect(await post({ ...fresh, spooledAt: new Date().toISOString() })).toMatchObject({ status_code: 201 });
    expect(await post({ ...body, data: { turn_id: "live", prompt: "live turn" } })).toMatchObject({ status_code: 201 });
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
