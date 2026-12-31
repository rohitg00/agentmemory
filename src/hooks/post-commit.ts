#!/usr/bin/env node
import { hookAuthHeaders, reportBlockedTransport, resolveHookEndpoint } from "./_endpoint.js";

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hookCwd } from "./_project.js";
import { isCaptureDeniedHere } from "./_capture-paths.js";

const exec = promisify(execFile);

function isSdkChildContext(payload: unknown): boolean {
  if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
  if (!payload || typeof payload !== "object") return false;
  return (payload as { entrypoint?: unknown }).entrypoint === "sdk-ts";
}

const ENDPOINT = resolveHookEndpoint();
const REST_URL = ENDPOINT.url;
const TIMEOUT_MS = 1500;

function authHeaders(): Record<string, string> {
  return hookAuthHeaders(ENDPOINT);
}

async function git(args: string[], cwd: string, { trim = true } = {}): Promise<string | null> {
  try {
    const { stdout } = await exec("git", args, { cwd, timeout: 1500 });
    return trim ? stdout.trim() : stdout;
  } catch {
    return null;
  }
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let data: Record<string, unknown> = {};
  if (input.trim()) {
    try {
      data = JSON.parse(input);
    } catch {
      // Direct invocation from .git/hooks/post-commit may pass no stdin.
    }
  }

  if (!data || typeof data !== "object") data = {};
  if (isSdkChildContext(data) || isCaptureDeniedHere(data, process.env["AGENTMEMORY_CWD"])) return;

  const cwd =
    hookCwd(data) || process.env["AGENTMEMORY_CWD"] || process.cwd();
  const sessionId =
    (data.session_id as string) ||
    process.env["AGENTMEMORY_SESSION_ID"] ||
    undefined;

  const sha =
    process.env["AGENTMEMORY_COMMIT_SHA"] ||
    (await git(["rev-parse", "HEAD"], cwd));
  if (!sha) return;

  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  const repo = await git(["config", "--get", "remote.origin.url"], cwd);
  const message = await git(["log", "-1", "--pretty=%B", sha], cwd);
  const author = await git(["log", "-1", "--pretty=%an <%ae>", sha], cwd);
  const authoredAt = await git(["log", "-1", "--pretty=%aI", sha], cwd);
  const filesRaw = await git(
    ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", sha],
    cwd,
    { trim: false },
  );
  const files = filesRaw ? filesRaw.split("\0").filter(Boolean) : undefined;

  const body = {
    sessionId,
    sha,
    branch: branch || undefined,
    repo: repo || undefined,
    message: message || undefined,
    author: author || undefined,
    authoredAt: authoredAt || undefined,
    files,
  };

  if (reportBlockedTransport(ENDPOINT)) return;
  try {
    await fetch(`${REST_URL}/agentmemory/session/commit`, {
      redirect: "error",
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // best-effort
  }
}

main().catch(() => process.exit(0));
