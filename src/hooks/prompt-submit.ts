#!/usr/bin/env node
import { codexHookEnabled } from "./_endpoint.js";
import { codexEvent, codexHost } from "../capture/event-id.js";
import { resolveProject, hookCwd } from "./_project.js";
import { stripPrivateData, captureObservation, isDrainChild, runDrainChild, withEventId } from "./_capture.js";

function isSdkChildContext(payload: unknown): boolean {
  if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
  if (!payload || typeof payload !== "object") return false;
  return (payload as { entrypoint?: unknown }).entrypoint === "sdk-ts";
}

const OBSERVE_TIMEOUT_MS = 3000;
const EXIT_CAP_MS = 3500;

async function main() {
  if (isDrainChild()) return runDrainChild();
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(input);
  } catch {
    return;
  }

  if (!data || typeof data !== "object") return;
  if (isSdkChildContext(data)) return;

  const enabled = codexHookEnabled("AGENTMEMORY_CODEX_TURNS");
  const sessionId = ((data.session_id || data.sessionId || data.conversation_id || (enabled && data.thread_id)) as string) || "unknown";

  const cwd = hookCwd(data) || process.cwd();
  const project = resolveProject(cwd);
  const bound = enabled ? codexEvent(project, sessionId, "prompt_submit", data) : undefined;
  if (enabled && codexHost(data) && !bound) return;

  const prompt = data.prompt ?? data.userPrompt;
  const body = {
    hookType: "prompt_submit",
    sessionId,
    project,
    cwd,
    timestamp: new Date().toISOString(),
    data: { ...(bound ? { turn_id: bound.turn.turnId } : {}), prompt: bound && typeof prompt === "string" ? stripPrivateData(prompt) : prompt },
  };
  const large = bound && typeof prompt === "string" && Buffer.byteLength(prompt) > 256 * 1024;
  void captureObservation(bound ? { ...body, eventId: bound.eventId } : withEventId(body, data), large ? 25000 : OBSERVE_TIMEOUT_MS);
  if (large) setTimeout(() => process.exit(0), 35000).unref();
  else setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
}

main().catch(() => process.exit(0));
