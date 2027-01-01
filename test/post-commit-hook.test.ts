import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const hook = join(import.meta.dirname, "..", "dist", "hooks", "post-commit.mjs");
const exec = promisify(execFile);

describe("post-commit hook", () => {
  let cwd: string;
  let env: NodeJS.ProcessEnv;
  let server: Server;
  let requests: Array<{ method?: string; url?: string; body: string }>;

  function git(...args: string[]): string {
    return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  }

  function commit(file: string) {
    writeFileSync(join(cwd, file), "hello\n");
    git("add", "--", file);
    git("commit", "-qm", file);
  }

  async function runHook() {
    const run = exec(process.execPath, [hook], { cwd, env, timeout: 5_000 });
    run.child.stdin?.end();
    await run;
  }

  async function postedCommit(): Promise<Record<string, unknown>> {
    await runHook();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "POST", url: "/agentmemory/session/commit" });
    const body = JSON.parse(requests[0]!.body);
    expect(body.sha).toBe(git("rev-parse", "HEAD"));
    return body;
  }

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "am-post-commit-"));
    requests = [];
    env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: cwd,
      USERPROFILE: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      AGENTMEMORY_CREDENTIAL_MODE: "explicit",
    };
    server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, body });
        res.writeHead(204).end();
      });
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    env.AGENTMEMORY_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    git("init", "-q", "--template=");
  });

  afterEach(async () => {
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("posts the files in the initial commit", async () => {
    commit("hello.txt");
    expect((await postedCommit()).files).toEqual(["hello.txt"]);
  });

  it("posts the original spelling of an initial commit filename", async () => {
    commit(" café.txt");
    expect((await postedCommit()).files).toEqual([" café.txt"]);
  });

  it("posts only the changed files in a subsequent commit", async () => {
    commit("hello.txt");
    commit("second.txt");
    expect((await postedCommit()).files).toEqual(["second.txt"]);
  });

  it("omits files for an empty initial commit", async () => {
    git("commit", "--allow-empty", "-qm", "empty");
    expect(await postedCommit()).not.toHaveProperty("files");
  });

  it("does not post before the repository has a commit", async () => {
    await runHook();
    expect(requests).toHaveLength(0);
  });
});
