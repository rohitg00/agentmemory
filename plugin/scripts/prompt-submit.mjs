#!/usr/bin/env node
import { codexHost, runCaptureHook, scrubHookPrompt, sendObservation, turnContext, withEventId } from "./_capture.mjs";
//#region src/hooks/prompt-submit.ts
const OBSERVE_TIMEOUT_MS = 3e3;
runCaptureHook((data) => {
	const { enabled, sessionId, cwd, project, folder, bound, original } = turnContext(data, "prompt_submit");
	if (enabled && codexHost(data) && !bound) return;
	const prompt = data.prompt ?? data.userPrompt;
	const body = {
		hookType: "prompt_submit",
		sessionId,
		...bound && original !== original.trim() ? { legacySessionJson: JSON.stringify(original) } : {},
		project: bound ? folder : project,
		cwd,
		timestamp: (/* @__PURE__ */ new Date()).toISOString(),
		data: bound && typeof prompt === "string" ? {
			turn_id: bound.turn.turnId,
			...scrubHookPrompt(prompt)
		} : { prompt }
	};
	sendObservation(bound ? {
		...body,
		eventId: bound.eventId
	} : withEventId(body, data), OBSERVE_TIMEOUT_MS);
});
//#endregion
export {};

//# sourceMappingURL=prompt-submit.mjs.map