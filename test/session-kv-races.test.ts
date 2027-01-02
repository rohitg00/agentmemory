import { describe, it, expect, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerObserveFunction } from "../src/functions/observe.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerEventTriggers } from "../src/triggers/events.js";
import { KV } from "../src/state/schema.js";
import type { Session } from "../src/types.js";

type Gate = { scope: string; key: string; phase: "get" | "set" };

function clone<T>(value: T): T {
  return value === null || value === undefined
    ? value
    : (JSON.parse(JSON.stringify(value)) as T);
}

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  let gate: (Gate & { release: () => void; promise: Promise<void> }) | null = null;

  function arm(scope: string, key: string, phase: "get" | "set"): () => void {
    let release!: () => void;
    const promise = new Promise<void>((res) => {
      release = res;
    });
    gate = { scope, key, phase, release, promise };
    return release;
  }

  async function maybeWait(scope: string, key: string, phase: "get" | "set") {
    if (gate && gate.scope === scope && gate.key === key && gate.phase === phase) {
      const g = gate;
      gate = null;
      await g.promise;
    }
  }

  return {
    store,
    armGetGate: (scope: string, key: string) => arm(scope, key, "get"),
    armSetGate: (scope: string, key: string) => arm(scope, key, "set"),
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      const value = clone((store.get(scope)?.get(key) as T) ?? null);
      await maybeWait(scope, key, "get");
      return value;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      const stored = clone(data);
      await maybeWait(scope, key, "set");
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, stored);
      return clone(stored);
    },
    update: async (
      scope: string,
      key: string,
      ops: Array<{ type: string; path: string; value?: unknown }>,
    ) => {
      if (!store.has(scope)) store.set(scope, new Map());
      const m = store.get(scope)!;
      const current = clone((m.get(key) as Record<string, unknown>) ?? {});
      for (const op of ops) {
        if (op.type === "set") current[op.path] = op.value;
      }
      m.set(key, current);
      return clone(current);
    },
    delete: async (scope: string, key: string) => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const m = store.get(scope);
      return m ? clone(Array.from(m.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const fns = new Map<string, Function>();
  return {
    fns,
    registerFunction: (idOrOpts: string | { id: string }, fn: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      fns.set(id, fn);
    },
    registerTrigger: () => {},
    trigger: async (
      idOrInput: string | { function_id: string; payload: unknown; action?: unknown },
      data?: unknown,
    ) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = fns.get(id);
      if (fn) return fn(payload);
      return null;
    },
  };
}

async function flush() {
  await new Promise((r) => setTimeout(r, 0));
}

describe("KV.sessions concurrent mutation races (finding 3)", () => {
  it("api::session::commit does not revert a concurrent mem::observe's observationCount increment", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerObserveFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);

    const session: Session = {
      id: "ses_race1",
      project: "/repo",
      cwd: "/repo",
      startedAt: new Date().toISOString(),
      status: "active",
      observationCount: 0,
    };
    await kv.set(KV.sessions, "ses_race1", session);

    const releaseCommitRead = kv.armGetGate(KV.sessions, "ses_race1");

    const commitPromise = sdk.trigger("api::session::commit", {
      body: { sha: "abc123def", sessionId: "ses_race1" },
    });

    await flush();

    const observePromise = sdk.trigger("mem::observe", {
      sessionId: "ses_race1",
      project: "/repo",
      cwd: "/repo",
      hookType: "prompt_submit",
      timestamp: new Date().toISOString(),
      data: { prompt: "do the thing" },
    });

    await flush();
    releaseCommitRead();

    await Promise.all([commitPromise, observePromise]);

    const finalSession = kv.store.get(KV.sessions)?.get("ses_race1") as Session;
    expect(finalSession.observationCount).toBe(1);
    expect(finalSession.commitShas).toEqual(["abc123def"]);
  });

  it("mem::observe's implicit session create does not clobber a concurrent api::session::start's title", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerObserveFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    sdk.fns.set("mem::context", async () => ({ context: "" }));

    const releaseStartWrite = kv.armSetGate(KV.sessions, "ses_race2");

    const startPromise = sdk.trigger("api::session::start", {
      body: {
        sessionId: "ses_race2",
        project: "/repo",
        cwd: "/repo",
        title: "fix the parser",
      },
    });

    await flush();

    const observePromise = sdk.trigger("mem::observe", {
      sessionId: "ses_race2",
      project: "/repo",
      cwd: "/repo",
      hookType: "prompt_submit",
      timestamp: new Date().toISOString(),
      data: { prompt: "Handle escaped quotes" },
    });

    await flush();
    releaseStartWrite();

    await Promise.all([startPromise, observePromise]);

    const finalSession = kv.store.get(KV.sessions)?.get("ses_race2") as Session;
    expect(finalSession.title).toBe("fix the parser");
    expect(finalSession.firstPrompt).toBe("Handle escaped quotes");
    expect(finalSession.summary).toBeUndefined();
    expect(finalSession.observationCount).toBe(1);
  });

  it("api::session::commit does not revert a concurrent api::session::end status update", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerApiTriggers(sdk as never, kv as never);

    const session: Session = {
      id: "ses_race5",
      project: "/repo",
      cwd: "/repo",
      startedAt: new Date().toISOString(),
      status: "active",
      observationCount: 3,
    };
    await kv.set(KV.sessions, "ses_race5", session);

    const releaseCommitRead = kv.armGetGate(KV.sessions, "ses_race5");

    const commitPromise = sdk.trigger("api::session::commit", {
      body: { sha: "deadbeef01", sessionId: "ses_race5" },
    });

    await flush();

    const endPromise = sdk.trigger("api::session::end", {
      body: { sessionId: "ses_race5" },
    });

    await flush();
    releaseCommitRead();

    await Promise.all([commitPromise, endPromise]);

    const finalSession = kv.store.get(KV.sessions)?.get("ses_race5") as Session;
    expect(finalSession.commitShas).toEqual(["deadbeef01"]);
    expect(finalSession.status).toBe("completed");
    expect(finalSession.endedAt).toBeTruthy();
  });

  it("a named session records its first prompt when it arrives after session start", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerObserveFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    sdk.fns.set("mem::context", async () => ({ context: "" }));

    const session = { sessionId: "ses_named", project: "/repo", cwd: "/repo" };
    await sdk.trigger("api::session::start", { body: { ...session, title: "Parser work" } });
    const started = await kv.get<Session>(KV.sessions, session.sessionId);
    expect(started?.title).toBe("Parser work");
    expect(started?.firstPrompt).toBeUndefined();
    expect(started?.summary).toBeUndefined();

    const timestamp = new Date().toISOString();
    await sdk.trigger("mem::observe", {
      ...session, hookType: "prompt_submit", timestamp, data: { prompt: "Handle escaped quotes" },
    });
    expect(await kv.get(KV.sessions, session.sessionId)).toMatchObject({
      title: "Parser work", firstPrompt: "Handle escaped quotes", firstPromptAt: timestamp,
    });
  });

  it("api::session::start does not reset an observation count or firstPrompt already created by mem::observe", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerObserveFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    sdk.fns.set("mem::context", async () => ({ context: "" }));

    const timestamp = new Date().toISOString();
    await sdk.trigger("mem::observe", {
      sessionId: "ses_race4",
      project: "/repo",
      cwd: "/repo",
      hookType: "prompt_submit",
      timestamp,
      data: { prompt: "do the thing" },
    });

    await sdk.trigger("api::session::start", {
      body: {
        sessionId: "ses_race4",
        project: "/repo",
        cwd: "/repo",
        title: "fix the parser",
      },
    });

    const finalSession = kv.store.get(KV.sessions)?.get("ses_race4") as Session;
    expect(finalSession.observationCount).toBe(1);
    expect(finalSession.firstPrompt).toBe("do the thing");
    expect(finalSession.firstPromptAt).toBe(timestamp);
    expect(finalSession.title).toBe("fix the parser");
    expect(finalSession.titleAt).toBeUndefined();
    expect(finalSession.status).toBe("active");
  });

  it.each(["titleAt", "agentTitleAt"])("api::session::start keeps the title of a resumed session and its %s over a placeholder, and neither over a real title", async (field) => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerApiTriggers(sdk as never, kv as never);
    sdk.fns.set("mem::context", async () => ({ context: "" }));
    const start = (title: string) => sdk.trigger("api::session::start", { body: { sessionId: "ses_resumed", project: "/repo", cwd: "/repo", title } });
    const stored = () => kv.store.get(KV.sessions)?.get("ses_resumed");
    const row = {
      title: "fix the cart total", [field]: "2026-12-19T10:04:00.000Z", fallbackTitle: "Edited cart.ts",
      firstPrompt: "status?", firstPromptAt: "2026-12-19T10:02:00.000Z", forgottenAt: "2026-12-19T10:06:00.000Z",
      summary: "Updated the tax calculation.",
    };
    await kv.set(KV.sessions, "ses_resumed", { id: "ses_resumed", project: "/repo", cwd: "/repo", startedAt: "2026-12-19T10:00:00.000Z", status: "completed", observationCount: 3, ...row });
    await start("New session - 2026-12-19T10:00:00.000Z");
    expect(stored()).toMatchObject(row);
    await start("fix the parser");
    expect(stored()).toMatchObject({ title: "fix the parser", summary: row.summary });
    expect(stored()).not.toHaveProperty(field);
  });
});
