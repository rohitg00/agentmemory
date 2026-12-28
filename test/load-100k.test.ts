import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const token = randomUUID();

function run(target: string, home: string, secret: string = token) {
  return promisify(execFile)(process.execPath, ["--import", "tsx", "benchmark/load-100k.ts"], {
    timeout: 10_000,
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home, AGENTMEMORY_URL: target, AGENTMEMORY_SECRET: secret,
      AGENTMEMORY_BENCH_AUTOSTART: "0", BENCH_OUT_DIR: home, BENCH_N: "1", BENCH_C: "1", BENCH_OPS: "1",
    },
  });
}

describe("load benchmark authorization", () => {
  it.each(["", "https://example.invalid", "http://localhost/other", "http://user:" + token + "@localhost", "http://localhost/?key=" + token])(
    "rejects unsafe targets before logging them (%#)",
    async target => {
      await expect(run(target, tmpdir())).rejects.toMatchObject({
        code: 1, stdout: "", stderr: expect.not.stringContaining(token),
      });
    },
  );

  it("uses only explicit credentials, keeps them out of reports and refuses redirects", async () => {
    const home = mkdtempSync(join(tmpdir(), "load-test-"));
    const headers: (string | undefined)[] = [];
    let redirect = false;
    const server = createServer((req, res) => {
      headers.push(req.headers.authorization);
      req.resume();
      if (redirect && req.url === "/agentmemory/remember") res.writeHead(307, { Location: "/other" });
      res.end("{}");
    });
    try {
      mkdirSync(join(home, ".agentmemory"));
      writeFileSync(join(home, ".agentmemory", "secret"), randomUUID());
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const origin = "http://127.0.0.1:" + address.port;
      const { stdout, stderr } = await run(origin, home);
      expect(headers.splice(0)).toEqual(Array(5).fill("Bearer " + token));
      const report = readdirSync(home).find(name => name.endsWith(".json"))!;
      expect(stdout + stderr + readFileSync(join(home, report), "utf8")).not.toContain(token);

      await run(origin, home, "");
      expect(headers.splice(0)).toEqual(Array(5).fill(undefined));
      redirect = true;
      await expect(run(origin, home)).rejects.toMatchObject({ stderr: expect.stringContaining("seeding produced 0 successes") });
      expect(headers).toHaveLength(2);
    } finally {
      server.close();
      rmSync(home, { force: true, recursive: true });
    }
  }, 30_000);
});
