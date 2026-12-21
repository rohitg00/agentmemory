// Talks to the agentmemory workspace endpoint. No Convex functions live here.
import { env } from "./_generated/server.js";
import { REQUEST_TIMEOUT_MS } from "./limits.js";

export type Reply = { status: number; body: unknown };

// No answer came back: the settings are wrong, the network failed or the
// request timed out. A message is safe to store and show.
export class Unanswered extends Error {
  constructor(
    readonly reason: "config" | "network" | "timeout",
    message: string,
  ) {
    super(message);
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Read inside handlers: component env vars do not exist at module scope.
function endpoint(): { url: string; token: string } {
  const origin = env.AGENTMEMORY_URL?.trim();
  const token = env.AGENTMEMORY_WORKSPACE_TOKEN?.trim();
  if (!origin) throw new Unanswered("config", "AGENTMEMORY_URL is not set. Pass it to the component in convex.config.ts.");
  if (!token) {
    throw new Unanswered("config", "AGENTMEMORY_WORKSPACE_TOKEN is not set. Pass it to the component in convex.config.ts.");
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Unanswered("config", "AGENTMEMORY_URL is not a valid URL.");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Unanswered("config", "AGENTMEMORY_URL must be the server origin, without a path, query or credentials.");
  }
  // The token must never cross the network in clear text.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new Unanswered("config", "AGENTMEMORY_URL must use https, except for a loopback address.");
  }
  if (!/^[^\s]{32,512}$/.test(token)) {
    throw new Unanswered("config", "AGENTMEMORY_WORKSPACE_TOKEN must be 32 to 512 characters without spaces.");
  }
  return { url: new URL("/agentmemory/workspace", url).toString(), token };
}

export async function workspace(request: Record<string, unknown>): Promise<Reply> {
  const { url, token } = endpoint();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: controller.signal,
      // A redirect must not carry the token to another host.
      redirect: "manual",
    });
    // A read that fails after the headers, such as a reset or the timeout,
    // must reach the catch below. Only a body that is not JSON is unreadable.
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  } catch {
    throw controller.signal.aborted
      ? new Unanswered("timeout", "agentmemory did not answer in time.")
      : new Unanswered("network", "Could not reach agentmemory.");
  } finally {
    clearTimeout(timer);
  }
}

export function retryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reason(body: unknown): string | undefined {
  return isRecord(body) && typeof body.error === "string" ? body.error : undefined;
}

// The server's own answer that a record is absent. A 404 from a proxy or a
// wrong URL carries a different body and must not pass as a finished delete.
export function gone({ status, body }: Reply): boolean {
  return (status === 404 && reason(body) === "Record not found") || (status === 410 && reason(body) === "Record forgotten");
}

// A success status without the server's own result. Something between the
// component and the server answered, so nothing is known about the record.
export const UNREADABLE =
  "agentmemory answered without a readable result. Check AGENTMEMORY_URL and anything between Convex and the server.";

// Text that is safe to store and show: the status only, never a response body.
export function explain(status: number): string {
  // A manual redirect surfaces as its 3xx status, or as 0 in some runtimes.
  if (status === 0 || (status >= 300 && status < 400)) {
    return "agentmemory answered with a redirect. Set AGENTMEMORY_URL to the final origin.";
  }
  switch (status) {
    case 401:
      return "agentmemory rejected the token (401). Check AGENTMEMORY_WORKSPACE_TOKEN and the server's workspaces.json.";
    case 403:
      return "The token lacks a permission for this team (403). Check its grants in workspaces.json.";
    case 404:
      return "agentmemory returned 404. Check AGENTMEMORY_URL.";
    case 410:
      return "agentmemory has forgotten this record (410).";
    case 413:
      return "The memory is too large for agentmemory (413).";
    case 503:
      return "agentmemory is unavailable (503). Check that the server runs and has a workspaces.json.";
    default:
      return "agentmemory returned " + status + ".";
  }
}
