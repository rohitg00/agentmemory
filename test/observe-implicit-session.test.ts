import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    store,
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    update: async (scope: string, key: string, updates: Array<{ path: string; value: unknown }>) => {
      const m = store.get(scope);
      if (!m) return;
      const v = (m.get(key) as Record<string, unknown>) ?? {};
      for (const u of updates) v[u.path] = u.value;
      m.set(key, v);
    },
    delete: async (scope: string, key: string) => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const m = store.get(scope);
      return m ? (Array.from(m.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const fns = new Map<string, Function>();
  return {
    fns,
    registerFunction: (
      idOrOpts: string | { id: string },
      fn: Function,
    ) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      fns.set(id, fn);
    },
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

describe("observe implicit session create", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("creates the session on first observe when project+cwd present and session record missing", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);

    const result = (await sdk.trigger("mem::observe", {
      sessionId: "ses_opencode_abc",
      project: "/home/user/myrepo",
      cwd: "/home/user/myrepo",
      hookType: "prompt_submit",
      timestamp: new Date().toISOString(),
      data: { prompt: "ship the helm chart" },
    })) as { observationId: string };

    expect(result.observationId).toBeTruthy();

    const sessionScope = kv.store.get("mem:sessions");
    expect(sessionScope).toBeTruthy();
    const session = sessionScope!.get("ses_opencode_abc") as Record<string, unknown>;
    expect(session).toBeTruthy();
    expect(session.id).toBe("ses_opencode_abc");
    expect(session.project).toBe("/home/user/myrepo");
    expect(session.cwd).toBe("/home/user/myrepo");
    expect(session.status).toBe("active");
    expect(session.observationCount).toBe(1);
    expect(session.firstPrompt).toBe("ship the helm chart");
    expect(session.firstPromptAt).toBe(session.startedAt);
  });

  it("does not implicit-create when project+cwd missing (test-payload back-compat)", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);

    await sdk.trigger("mem::observe", {
      sessionId: "ses_no_project",
      hookType: "post_tool_use",
      timestamp: new Date().toISOString(),
      data: { tool_name: "Read", tool_input: { file_path: "x.ts" } },
    });

    const sessionScope = kv.store.get("mem:sessions");
    // Either no scope at all, or no entry for this session
    expect(sessionScope?.get("ses_no_project")).toBeUndefined();
  });

  it("does not overwrite an existing session when one already exists", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);

    await kv.set("mem:sessions", "ses_existing", {
      id: "ses_existing",
      project: "/orig/project",
      cwd: "/orig/cwd",
      startedAt: "2026-01-01T00:00:00Z",
      status: "active",
      observationCount: 7,
      firstPrompt: "original first prompt",
    });

    await sdk.trigger("mem::observe", {
      sessionId: "ses_existing",
      project: "/different/project",
      cwd: "/different/cwd",
      hookType: "post_tool_use",
      timestamp: new Date().toISOString(),
      data: { tool_name: "Read" },
    });

    const session = kv.store.get("mem:sessions")!.get("ses_existing") as Record<string, unknown>;
    // Original project + firstPrompt preserved
    expect(session.project).toBe("/orig/project");
    expect(session.firstPrompt).toBe("original first prompt");
    // Counter bumped, updatedAt refreshed
    expect(session.observationCount).toBe(8);
    expect(session.updatedAt).toBeTruthy();
  });

  it("names the session after the person's words, not after a task notice or a one-word reply", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);
    const session = () => kv.store.get("mem:sessions")!.get("ses_named") as Record<string, unknown>;
    const send = (hookType: string, minute: number, data: Record<string, unknown>) =>
      sdk.trigger("mem::observe", {
        sessionId: "ses_named",
        project: "shop",
        cwd: "/src/shop",
        hookType,
        timestamp: `2026-12-19T10:0${minute}:00.000Z`,
        data,
      });

    await send("prompt_submit", 1, { prompt: "<task-notification>\n<task-id>b9</task-id>\n</task-notification>" });
    expect(session().firstPrompt).toContain("<task-notification>");
    expect(session()).not.toHaveProperty("title");
    await send("prompt_submit", 2, { prompt: "status?" });
    expect(session()).toMatchObject({ firstPrompt: "status?", firstPromptAt: "2026-12-19T10:02:00.000Z" });
    expect(session().title).toBeUndefined();
    await send("prompt_submit", 4, { prompt: "[Image #1] fix the cart total" });
    expect(session()).toMatchObject({ title: "fix the cart total", titleAt: "2026-12-19T10:04:00.000Z", firstPrompt: "status?" });
    await send("prompt_submit", 5, { prompt: "now write the release notes" });
    expect(session().title).toBe("fix the cart total");
    await send("prompt_submit", 3, { prompt: "add tax to the cart", backfill: true });
    expect(session()).toMatchObject({ title: "add tax to the cart", firstPrompt: "status?" });
    await send("prompt_submit", 1, { prompt: "open the cart page first", backfill: true });
    expect(session()).toMatchObject({
      title: "open the cart page first", titleAt: "2026-12-19T10:01:00.000Z",
      firstPrompt: "open the cart page first", firstPromptAt: "2026-12-19T10:01:00.000Z",
    });

    await send("session_updated", 6, { title: "New session - 2026-12-19T10:00:00.000Z" });
    expect(session().title).toBe("open the cart page first");
    await send("session_updated", 7, { title: "Cart tax and totals" });
    expect(session()).toMatchObject({ title: "Cart tax and totals", agentTitleAt: "2026-12-19T10:07:00.000Z" });
    expect(session().titleAt).toBeUndefined();
    await send("prompt_submit", 8, { prompt: "fix the checkout page" });
    expect(session().title).toBe("Cart tax and totals");
  });

  it("does not name a session after text that was only pasted", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const { sessionTitle } = await import("../src/functions/session-title.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);
    const session = () => kv.store.get("mem:sessions")!.get("ses_paste") as never;
    const send = (minute: number, prompt: string) =>
      sdk.trigger("mem::observe", {
        sessionId: "ses_paste",
        project: "shop",
        cwd: "/src/shop",
        hookType: "prompt_submit",
        timestamp: `2026-12-19T10:0${minute}:00.000Z`,
        data: { prompt },
      });

    await send(1, '<pasted_content id="a1">\nTypeError: x is not a function at cart.ts\n</pasted_content id="a1">');
    expect(session()).toMatchObject({ firstPrompt: expect.stringContaining("TypeError: x is not a function") });
    expect(sessionTitle(session())).toBeUndefined();
    await send(2, "fix the checkout total");
    expect(sessionTitle(session())).toBe("fix the checkout total");
    expect(session()).toMatchObject({ firstPrompt: expect.stringContaining("TypeError") });
  });
});
