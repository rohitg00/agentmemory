import { afterEach, describe, expect, it, vi } from "vitest";
import { registerContextFunction } from "../src/functions/context.js";
import { registerMigrateFunction } from "../src/functions/migrate.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const database = vi.hoisted(() => vi.fn());
vi.mock("better-sqlite3", () => ({ default: database }));
vi.mock("../src/functions/path-guard.js", () => ({
  confinePath: async () => ({ ok: true, path: "package.json" }),
}));

async function migrate(sessions: object[], summaries: object[]) {
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
  const tables: Record<string, object[]> = { sessions, observations: [], session_summaries: summaries };
  database.mockReturnValue({
    prepare: (sql: string) => ({ all: () => tables[/FROM (\w+)/.exec(sql)![1]] }),
    close: vi.fn(),
  });
  const sdk = mockSdk();
  const kv = mockKV();
  registerMigrateFunction(sdk as never, kv as never);
  registerContextFunction(sdk as never, kv as never, 4000);
  expect(await sdk.trigger("mem::migrate", { dbPath: "legacy.sqlite" })).toMatchObject({
    success: true, sessionCount: sessions.length, summaryCount: summaries.length,
  });
  const context = async (project: string) => {
    const result = await sdk.trigger("mem::context", { sessionId: "current", project }) as { context: string };
    return result.context;
  };
  return { kv, context };
}

describe("SQLite summary ownership", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("retrieves sessions by the imported project path when summaries use a source label or omit it", async () => {
    const { kv, context } = await migrate([
      { session_id: "label", project_path: "/work/app", project: "display-name" },
      { id: "missing", project_path: "/work/app" },
      { session_id: "short", project_path: "/work/app" },
      { session_id: "windows", project_path: "C:\\work\\reports" },
    ], [
      { session_id: "label", project: "display-name", title: "Label summary" },
      { session_id: "missing", title: "Unlabelled summary" },
      { session_id: "short", project: "app", title: "Path summary" },
      { session_id: "windows", project: "reports", title: "Windows summary" },
    ]);
    const history = await context("/work/app");
    for (const title of ["Label summary", "Unlabelled summary", "Path summary"]) expect(history).toContain(title);
    expect(await context("app")).toBe("");
    expect(await context("C:\\work\\reports")).toContain("Windows summary");
    expect(await kv.get(KV.summaries, "label")).toMatchObject({ project: "/work/app" });
  });

  it("preserves foreign labels, orphans and ambiguous associations without exposing them", async () => {
    const { kv, context } = await migrate([
      { session_id: "foreign", project_path: "/work/app", project: "display-name" },
      { session_id: "conflict", project_path: "/work/app", project: "display-name" },
      { session_id: "ambiguous", project_path: "/work/api" },
      { session_id: "other", project_path: "/elsewhere/api" },
      { session_id: "duplicate", project_path: "/work/first" },
      { session_id: "duplicate", project_path: "/work/second" },
    ], [
      { session_id: "foreign", project: "app" },
      { session_id: "conflict", project: "display-name", project_path: "/elsewhere/app" },
      { session_id: "ambiguous", project: "api" },
      { session_id: "orphan", project: "display-name" },
      { session_id: "duplicate" },
    ]);
    for (const [id, project] of [
      ["foreign", "app"], ["conflict", "display-name"], ["ambiguous", "api"],
      ["orphan", "display-name"], ["duplicate", "unknown"],
    ]) {
      expect(await kv.get(KV.summaries, id)).toMatchObject({ project });
    }
    for (const project of ["/work/app", "/work/api", "/elsewhere/api", "/work/second"]) {
      expect(await context(project)).toBe("");
    }
  });
});
