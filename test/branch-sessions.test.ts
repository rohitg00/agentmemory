import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerBranchAwareFunction } from "../src/functions/branch-aware.js";
import { InMemoryKV } from "../src/mcp/in-memory-kv.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";

type Response = { status_code: number; body: { sessions: Array<{ id: string }> } };

function setup() {
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  const kv = new InMemoryKV();
  const sdk = {
    registerFunction: (id: string, handler: (request: unknown) => Promise<unknown>) =>
      handlers.set(id, handler),
    registerTrigger: () => {},
    on: () => {},
    trigger: ({ function_id, payload }: { function_id: string; payload: unknown }) =>
      handlers.get(function_id)!(payload),
  };
  registerBranchAwareFunction(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never);
  const request = (cwd: string) =>
    handlers.get("api::branch-sessions")!({ headers: {}, query_params: { cwd } }) as Promise<Response>;
  return { kv, request };
}

describe("GET /agentmemory/branch/sessions", () => {
  let root: string;
  let main: string;
  let linked: string;
  let nested: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "amem-branch-sessions-")));
    main = join(root, "main");
    linked = join(root, "worktree");
    nested = join(linked, "src");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q", "-b", "main", main);
    git("-C", main, "-c", "user.name=Test", "-c", "user.email=test@example.test",
      "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`,
      "commit", "-q", "--allow-empty", "-m", "initial");
    git("-C", main, "worktree", "add", "-q", "-b", "feature", linked);
    mkdirSync(nested);
    mkdirSync(join(root, "worktree2"));
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["main checkout", () => main, "main", false, ["main-session"]],
    ["linked checkout", () => linked, "feature", true, ["linked-root-session", "linked-nested-session"]],
    ["linked subdirectory", () => nested, "feature", true, ["linked-root-session", "linked-nested-session"]],
  ] as const)("filters sessions for the %s", async (_label, cwd, branch, isWorktree, ids) => {
    const { kv, request } = setup();
    for (const [id, cwd, startedAt] of [
      ["main-session", main, "2026-01-01"],
      ["linked-nested-session", nested, "2026-01-01"],
      ["linked-root-session", linked + sep, "2026-01-02"],
      ["prefix-sibling-session", join(root, "worktree2"), "2026-01-01"],
    ]) {
      await kv.set(KV.sessions, id, {
        id, cwd, project: "main", startedAt, status: "completed", observationCount: 0,
      });
    }

    const response = await request(cwd());
    expect(response).toMatchObject({
      status_code: 200,
      body: { success: true, projectRoot: main, branch, isWorktree },
    });
    expect(response.body.sessions.map(({ id }) => id)).toEqual(ids);
  });

  it("returns no sessions for an empty linked worktree", async () => {
    const { kv, request } = setup();
    await kv.set(KV.sessions, "main-session", {
      id: "main-session", cwd: main, project: main, startedAt: "2026-01-01",
      status: "completed", observationCount: 0,
    });
    const response = await request(linked);
    expect(response.body.sessions).toEqual([]);
  });

  it("retains the cwd fallback when Git detection fails", async () => {
    const { request } = setup();
    const missing = join(root, "missing");
    expect(await request(missing)).toMatchObject({
      status_code: 200,
      body: { success: true, projectRoot: missing, branch: null, isWorktree: false, sessions: [] },
    });
  });
});
