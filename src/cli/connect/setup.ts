import { randomBytes } from "node:crypto";
import { isEnvFileValue } from "../../config.js";
import { readClientFileSettings, resolveClientSecret, secretTransportAllowed } from "../../secret-store.js";
import { VERSION } from "../../version.js";
import type { ConnectAdapter } from "./types.js";
import { isRecord } from "./util.js";

const PROJECT = "agentmemory-setup";
const LOCAL = "http://localhost:3111";
const RUNBOOK = "https://raw.githubusercontent.com/rohitg00/agentmemory/main/INSTALL_FOR_AGENTS.md";
// Node uses a base-36 timestamp and a short suffix. Native workers use
// milliseconds and a UUIDv4, compact in Rust and hyphenated in Blood.
const nodeId = /[a-z0-9]{1,12}_[a-f0-9]{12}/;
const rustId = /[0-9]{13}_[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}/;
const bloodId = /[0-9]{13}_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/;
const RECEIPT = new RegExp(`^(amsetup[a-f0-9]{24}):(mem_(?:(${nodeId.source})|${rustId.source}|${bloodId.source}))$`);

function inventory(adapters: readonly ConnectAdapter[]) {
  const warnings: string[] = [];
  const agents = adapters.flatMap(adapter => {
    try {
      if (adapter.detect(() => warnings.push(adapter.name))) {
        return [{ name: adapter.name, autoCapture: adapter.autoCapture ?? null }];
      }
    } catch {
      warnings.push(adapter.name);
    }
    return [];
  });
  return {
    version: VERSION, platform: process.platform, wsl: Boolean(process.env.WSL_DISTRO_NAME),
    agents, warnings, runbook: RUNBOOK,
  };
}

class SetupError extends Error {}

function personalServer() {
  const env = process.env;
  if (env.AGENTMEMORY_WORKSPACE_TOKEN !== undefined) {
    throw new SetupError("Use workspace_search with the client's workspace token instead of a personal check.");
  }
  if (!env.AGENTMEMORY_URL && env.III_REST_PORT && env.III_REST_PORT !== "3111") {
    throw new SetupError("Set AGENTMEMORY_URL explicitly for a custom port.");
  }
  const url = (env.AGENTMEMORY_URL ?? LOCAL).replace(/\/+$/, "");
  if (!/^https?:\/\/[^/?#@\\\s]+$/i.test(url) || !secretTransportAllowed(url)) {
    throw new SetupError("Set AGENTMEMORY_URL to an HTTPS or loopback server origin without credentials or a path.");
  }

  // A shell override must never send a different server's saved secret to a peer or tunnel.
  const shellSecret = isEnvFileValue("AGENTMEMORY_SECRET") ? undefined : env.AGENTMEMORY_SECRET;
  const secret = url === LOCAL
    ? resolveClientSecret(url, { ...env, AGENTMEMORY_SECRET: shellSecret }, readClientFileSettings())
    : !isEnvFileValue("AGENTMEMORY_URL") && resolveClientSecret(url, {
        AGENTMEMORY_CREDENTIAL_MODE: "explicit", AGENTMEMORY_SECRET: shellSecret,
      });
  if (!secret) throw new SetupError("Supply AGENTMEMORY_URL and AGENTMEMORY_SECRET together in the client environment.");

  return async (route: "remember" | "smart-search" | `memories/${string}`, body?: Record<string, unknown>) => {
    const response = await fetch(`${url}/agentmemory/${route}`, {
      method: body ? "POST" : "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new SetupError(`${route} failed (HTTP ${response.status}). Check server access.`);
    const data: unknown = await response.json();
    if (!isRecord(data)) throw new SetupError(`Unexpected response from ${route}.`);
    return data;
  };
}

export async function runSetup(args: string[], adapters: readonly ConnectAdapter[]): Promise<void> {
  if (args[0] === "setup" && args.length === 1) {
    console.log(JSON.stringify(inventory(adapters)));
    return;
  }
  const create = args[0] === "setup" && args[1] === "--create-check" && args.length === 2;
  const match = args[0] === "setup" && args[1] === "--verify" && args.length === 3
    ? RECEIPT.exec(args[2]) : null;
  if (!create && !match) {
    console.error("Usage: agentmemory connect setup [--create-check | --verify <receipt>]");
    process.exitCode = 2;
    return;
  }

  const marker = match?.[1] ?? "amsetup" + randomBytes(12).toString("hex");
  let id = match?.[2];
  try {
    const request = personalServer();
    if (create) {
      const { success, memory } = await request("remember", {
        project: PROJECT, content: marker, type: "fact", ttlDays: 1,
      });
      if (success !== true || !isRecord(memory) || memory.project !== PROJECT ||
          memory.content !== marker || typeof memory.id !== "string" || !RECEIPT.test(`${marker}:${memory.id}`)) {
        throw new SetupError("Could not confirm the saved check. Inspect the setup project before retrying.");
      }
      id = memory.id;
    }
    const { results } = await request("smart-search", {
      project: PROJECT, query: marker, targetLayer: "memory", limit: 3, includeLessons: false,
    });
    const receipt = `${marker}:${id}`;
    const guide = RECEIPT.exec(receipt)?.[3] ? RUNBOOK : "INSTALL_FOR_AGENTS.md and node dist/cli.mjs from the same native server checkout";
    if (!Array.isArray(results) || !results.some(r =>
      isRecord(r) && r.layer === "memory" && r.obsId === id && r.title === marker)) {
      throw new SetupError("Exact memory missing. Check the server, scope and expiry. Do not create a second check.");
    }
    // Compact search hits omit expiry and can outlive the check until cleanup runs.
    const { memory } = await request(`memories/${id}`);
    if (!isRecord(memory) || memory.id !== id || memory.project !== PROJECT || memory.content !== marker ||
        typeof memory.forgetAfter !== "string" || !(Date.parse(memory.forgetAfter) > Date.now())) {
      throw new SetupError("Check expired or could not be confirmed. Leave verification pending.");
    }
    console.log(JSON.stringify({
      verified: true, transport: "REST", project: PROJECT, marker, id, receipt,
      ...(create && {
        continuation: `Use ${guide} to connect my coding agents here to my existing server. Verify receipt ${receipt}. Do not start a server or create another check.`,
      }),
    }));
  } catch (error) {
    // Keep the receipt for a read-only retry, without printing remote bodies, URLs or credentials.
    const message = error instanceof SetupError ? error.message : "Could not verify the server response. Check the connection and endpoint.";
    console.error(JSON.stringify({ verified: false, receipt: id && `${marker}:${id}`, error: message }));
    process.exitCode = 1;
  }
}
