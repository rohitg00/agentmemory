#!/usr/bin/env node
import { codexHost, runCaptureHook, scrubHookPrompt, sendObservation, turnContext, withEventId } from "./_capture.js";

const OBSERVE_TIMEOUT_MS = 3000;

runCaptureHook((data) => {
  const { enabled, sessionId, cwd, project, folder, bound, original } = turnContext(data, "prompt_submit");
  if (enabled && codexHost(data) && !bound) return;

  const prompt = data.prompt ?? data.userPrompt;
  const body = {
    hookType: "prompt_submit",
    sessionId,
    ...(bound && original !== original.trim() ? { legacySessionJson: JSON.stringify(original) } : {}),
    project: bound ? folder : project,
    cwd,
    timestamp: new Date().toISOString(),
    data: bound && typeof prompt === "string" ? { turn_id: bound.turn.turnId, ...scrubHookPrompt(prompt) } : { prompt },
  };
  sendObservation(bound ? { ...body, eventId: bound.eventId } : withEventId(body, data), OBSERVE_TIMEOUT_MS);
});
