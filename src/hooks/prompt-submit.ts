#!/usr/bin/env node
import { readHookInput } from "./_input.js";
import { codexHookEnabled } from "./_endpoint.js";
import { codexEvent, codexHost, hookSessionId } from "../capture/event-id.js";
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
  const project = enabled ? resolveProject(cwd).trim() : resolveProject(cwd);
  const bound = enabled ? codexEvent(project, sessionId, "prompt_submit", data) : undefined;
  if (enabled && codexHost(data) && !bound) return;

  const prompt = data.prompt ?? data.userPrompt;
  const body = {
    hookType: "prompt_submit",
    sessionId,
    project,
    cwd,
    timestamp: new Date().toISOString(),
    data: bound && typeof prompt === "string" ? { turn_id: bound.turn.turnId, ...scrubHookPrompt(prompt) } : { prompt },
  };
  void captureObservation(bound ? { ...body, eventId: bound.eventId } : withEventId(body, data), OBSERVE_TIMEOUT_MS);
  setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
}

main().catch(() => process.exit(0));
