#!/usr/bin/env node
import { captureAddress, runCaptureHook, sendObservation, truncateText, withEventId } from "./_capture.mjs";
//#region src/hooks/task-completed.ts
const OBSERVE_TIMEOUT_MS = 2e3;
runCaptureHook((data) => {
	sendObservation(withEventId({
		hookType: "task_completed",
		...captureAddress(data),
		timestamp: (/* @__PURE__ */ new Date()).toISOString(),
		data: {
			task_id: data.task_id,
			task_subject: data.task_subject,
			task_description: typeof data.task_description === "string" ? truncateText(data.task_description, 2e3) : "",
			teammate_name: data.teammate_name,
			team_name: data.team_name
		}
	}, {}, void 0, { stable: Boolean(data.task_id) }), OBSERVE_TIMEOUT_MS);
});
//#endregion
export {};

//# sourceMappingURL=task-completed.mjs.map