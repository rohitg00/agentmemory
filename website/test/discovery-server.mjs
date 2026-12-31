import { after, before } from "node:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

export function setupSite({ auth = true, env = {} } = {}) {
  let base = process.env.SITE_TEST_URL?.replace(/\/$/, "");
  let server;

  before(async () => {
    if (base) return;
    const bin = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
    server = spawn(process.execPath, [bin, "start", "-H", "127.0.0.1", "-p", "0"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...process.env, NO_COLOR: "1", VERCEL_ENV: "", WEBMCP_ORIGIN_TRIAL_TOKEN: "",
        AGENTMEMORY_CATALOG_SIGNING_KEY: auth ? randomBytes(32).toString("base64url") : "",
        ...env,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let log = "";
    while (!base) {
      const [chunk] = await once(server.stdout, "data", { signal: AbortSignal.timeout(15000) });
      log += chunk;
      base = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    }
    server.stdout.resume();
  });

  after(() => server?.kill());
  const get = (path, options) => fetch(base + path, { redirect: "manual", ...options });
  get.base = () => base;
  return get;
}
