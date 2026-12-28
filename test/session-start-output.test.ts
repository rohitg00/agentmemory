import { describe, expect, it } from "vitest";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const script = join(resolve(__dirname, ".."), "plugin", "scripts", "session-start.mjs");
const CONTEXT = '<agentmemory-context project="repo">remembered "quoted"\nline</agentmemory-context>';

const HOST_ENV_KEYS = [
  "AGENTMEMORY_INJECT_CONTEXT",
  "DEVIN_PROJECT_DIR",
  "FACTORY_PROJECT_DIR",
  "DROID_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL",
  "CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET",
  "CLAUDE_PLUGIN_OPTION_AGENT_ID",
];

async function runSessionStart(
  payload: Record<string, unknown>,
  env: Record<string, string> = {},
  statuses: number[] = [200],
) {
  const secret = randomUUID();
  const requests: Array<{ path?: string; method?: string; authenticated: boolean; body: unknown }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const status = statuses[requests.length] ?? 200;
      requests.push({
        path: req.url, method: req.method, authenticated: req.headers.authorization === `Bearer ${secret}`,
        body: body && JSON.parse(body),
      });
      if (status === 307) res.setHeader("Location", "/unexpected");
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ context: CONTEXT }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("test server did not bind to a TCP port");
  }
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  for (const k of HOST_ENV_KEYS) delete baseEnv[k];
  try {
    const child = spawn(process.execPath, [script], {
      env: {
        ...baseEnv,
        AGENTMEMORY_URL: `http://127.0.0.1:${address.port}`,
        AGENTMEMORY_SECRET: secret,
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stdin.end(JSON.stringify(payload));
    await new Promise<void>((resolveExit, reject) => {
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error("session-start timed out"));
      }, 5000);
      child.on("error", reject);
      child.on("close", () => {
        clearTimeout(timeout);
        resolveExit();
      });
    });
    return { stdout, stderr, requests };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const hookPayload = {
  session_id: "ses-1",
  cwd: "/repo",
  hook_event_name: "SessionStart",
  source: "startup",
};

describe("session-start stdout shape", () => {
  it("reads scoped context after a conflicting start without retrying registration", async () => {
    const { stdout, requests } = await runSessionStart(hookPayload, {
      AGENTMEMORY_INJECT_CONTEXT: "true", AGENTMEMORY_PROJECT_NAME: "billing", AGENT_ID: "laptop",
    }, [409, 200]);
    const scope = { sessionId: "ses-1", project: "billing", agentId: "laptop", contextScope: "default" };
    expect(requests).toEqual([
      { path: "/agentmemory/session/start", method: "POST", authenticated: true, body: { ...scope, cwd: "/repo" } },
      { path: "/agentmemory/context", method: "POST", authenticated: true, body: scope },
    ]);
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toBe(CONTEXT);
  });

  it.each([
    { inject: "false", statuses: [409] },
    { inject: "true", statuses: [401] },
    { inject: "true", statuses: [403] },
    { inject: "true", statuses: [409, 403] },
    { inject: "true", statuses: [409, 307] },
  ])("stays silent on $statuses with injection $inject", async ({ inject, statuses }) => {
    const { stdout, stderr, requests } = await runSessionStart(hookPayload, { AGENTMEMORY_INJECT_CONTEXT: inject }, statuses);
    expect(stdout).toBe("");
    expect(requests).toHaveLength(statuses.length);
    if (statuses.includes(403)) expect(stderr).toContain("HTTP 403");
  });

  it("wraps context in the structured SessionStart envelope for hook_event_name payloads", async () => {
    const { stdout, requests } = await runSessionStart(hookPayload, {
      AGENTMEMORY_INJECT_CONTEXT: "true",
    });
    expect(requests).toHaveLength(1);
    expect(JSON.parse(stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: CONTEXT,
      },
    });
  });

  it("keeps plain text for payloads without hook_event_name", async () => {
    const { stdout } = await runSessionStart(
      { sessionId: "ses-2", cwd: "/repo" },
      { AGENTMEMORY_INJECT_CONTEXT: "true" },
    );
    expect(stdout).toBe(CONTEXT);
  });

  it("keeps plain text on hosts that read stdout as context", async () => {
    const { stdout } = await runSessionStart(hookPayload, {
      AGENTMEMORY_INJECT_CONTEXT: "true",
      FACTORY_PROJECT_DIR: "/repo",
    });
    expect(stdout).toBe(CONTEXT);
  });

  it("keeps the camelCase additional_context shape for sessionStart payloads", async () => {
    const { stdout } = await runSessionStart(
      { conversation_id: "c-1", hook_event_name: "sessionStart", cursor_version: "1.0" },
      { AGENTMEMORY_INJECT_CONTEXT: "true" },
    );
    expect(JSON.parse(stdout)).toEqual({ additional_context: CONTEXT });
  });

  it("prints nothing when injection is off, for either payload shape", async () => {
    const structured = await runSessionStart(hookPayload);
    const plain = await runSessionStart({ sessionId: "ses-3", cwd: "/repo" });
    expect(structured.stdout).toBe("");
    expect(plain.stdout).toBe("");
  });
});
