#!/usr/bin/env node
import { captureAddress, runCaptureHook, sendObservation, withEventId } from "./_capture.mjs";
//#region src/hooks/notification.ts
const OBSERVE_TIMEOUT_MS = 2e3;
runCaptureHook((data) => {
	const notificationType = data.notification_type ?? data.notificationType;
	if (notificationType !== "permission_prompt") return;
	const promptId = [data.prompt_id, data.promptId].find((v) => typeof v === "string" && v.length > 0);
	const body = {
		hookType: "notification",
		...captureAddress(data),
		timestamp: (/* @__PURE__ */ new Date()).toISOString(),
		data: {
			notification_type: notificationType,
			title: data.title,
			message: data.message
		}
	};
	sendObservation(withEventId(body, {}, {
		...body.data,
		prompt_id: promptId,
		agent_id: data.agent_id
	}, { stable: promptId !== void 0 }), OBSERVE_TIMEOUT_MS);
});
//#endregion
export {};

//# sourceMappingURL=notification.mjs.map