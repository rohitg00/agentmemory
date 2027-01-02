import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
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
  let mainGitRoot: string;
  let linked: string;
  let nested: string;

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "amem-branch-sessions-")));
    main = join(root, "main");
    linked = join(root, "worktree");
    nested = join(linked, "src");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q", "-b", "main", main);
    git("-C", main, "-c", "user.name=Test", "-c", "user.email=test@example.test",
      "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`,
      "commit", "-q", "--allow-empty", "-m", "initial");
    mainGitRoot = git("-C", main, "rev-parse", "--show-toplevel").toString().trim();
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
      ["main-session", mainGitRoot, "2026-01-01"],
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
      body: { success: true, projectRoot: isWorktree ? main : mainGitRoot, branch, isWorktree },
    });
    expect(response.body.sessions.map(({ id }) => id)).toEqual(ids);
  });

  it("includes sessions recorded through a worktree alias from either path", async () => {
    const { kv, request } = setup();
    const alias = join(root, "alias");
    symlinkSync(linked, alias, "junction");
    await kv.set(KV.sessions, "alias-session", {
      id: "alias-session", cwd: join(alias, "src"), project: "main", startedAt: "2026-01-01",
      status: "completed", observationCount: 0,
    });

    for (const cwd of [linked, alias]) {
      const response = await request(cwd);
      expect.soft(response.body.sessions.map(({ id }) => id)).toEqual(["alias-session"]);
    }
  });

  it("includes sessions from directories that no longer exist in the worktree", async () => {
    const { kv, request } = setup();
    const alias = join(root, "historical-alias");
    symlinkSync(linked, alias, "junction");
    await kv.set(KV.sessions, "historical-session", {
      id: "historical-session", cwd: join(alias, "removed", "subdir"), project: "main", startedAt: "2026-01-01",
      status: "completed", observationCount: 0,
    });
    const response = await request(linked);
    expect(response.body.sessions.map(({ id }) => id)).toEqual(["historical-session"]);
  });

  it("keeps main checkout results from a subdirectory reached through an alias", async () => {
    const { kv, request } = setup();
    const alias = join(root, "main-alias");
    mkdirSync(join(main, "src"));
    symlinkSync(main, alias, "junction");
    const cwd = join(alias, "src");
    await kv.set(KV.sessions, "main-alias-session", {
      id: "main-alias-session", cwd, project: basename(main), startedAt: "2026-01-01",
      status: "completed", observationCount: 0,
    });

    const response = await request(cwd);
    expect(response).toMatchObject({
      status_code: 200,
      body: { success: true, projectRoot: mainGitRoot, branch: "main", isWorktree: false },
    });
    expect(response.body.sessions.map(({ id }) => id)).toEqual(["main-alias-session"]);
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
