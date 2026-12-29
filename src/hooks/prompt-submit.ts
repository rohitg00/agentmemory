#!/usr/bin/env node
import { readHookInput } from "./_input.js";
import { codexHookEnabled } from "./_endpoint.js";
import { codexEvent, codexHost, hookSessionId, originalHookSessionId } from "../capture/event-id.js";
import { resolveProject, hookCwd } from "./_project.js";
import { isCaptureDeniedHere } from "./_capture-paths.js";
import { captureObservation, isDrainChild, runDrainChild, withEventId } from "./_capture.js";
import { scrubHookPrompt } from "../functions/privacy.js";

function isSdkChildContext(payload: unknown): boolean {
  if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
  if (!payload || typeof payload !== "object") return false;
  return (payload as { entrypoint?: unknown }).entrypoint === "sdk-ts";
}

const OBSERVE_TIMEOUT_MS = 3000;
const EXIT_CAP_MS = 3500;

async function main() {
  if (isDrainChild()) return runDrainChild();
  const payload = await readHookInput();
  if (!payload) return;
  const { data } = payload;
  if (isSdkChildContext(data) || isCaptureDeniedHere(data)) return;

  const enabled = codexHookEnabled("AGENTMEMORY_CODEX_TURNS");
  const sessionId = hookSessionId(data, enabled);

  const cwd = hookCwd(data) || process.cwd();
  const folder = resolveProject(cwd);
  const project = enabled ? folder.trim() : folder;
  const bound = enabled ? codexEvent(project, sessionId, "prompt_submit", data) : undefined;
  if (enabled && codexHost(data) && !bound) return;

  const prompt = data.prompt ?? data.userPrompt;
  // The content ID uses the canonical address. A v1 local drain may
  // have stored the turn under the original folder or session spelling.
  const original = bound ? originalHookSessionId(data, enabled) : sessionId;
  const body = {
    hookType: "prompt_submit",
    sessionId,
    ...(bound && original !== original.trim() ? { legacySessionJson: JSON.stringify(original) } : {}),
    project: bound ? folder : project,
    cwd,
    timestamp: new Date().toISOString(),
    data: bound && typeof prompt === "string" ? { turn_id: bound.turn.turnId, ...scrubHookPrompt(prompt) } : { prompt },
  };
  void captureObservation(bound ? { ...body, eventId: bound.eventId } : withEventId(body, data), OBSERVE_TIMEOUT_MS);
  setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
}

main().catch(() => process.exit(0));
