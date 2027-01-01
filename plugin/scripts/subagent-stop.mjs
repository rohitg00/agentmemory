#!/usr/bin/env node
import { captureAddress, runCaptureHook, sendObservation, stripPrivateData, truncateText, withEventId } from "./_capture.mjs";
//#region src/hooks/subagent-stop.ts
const OBSERVE_TIMEOUT_MS = 2e3;
runCaptureHook((data) => {
	const agentId = data.agent_id || data.agentId || data.agentName;
	const agentType = data.agent_type || data.agentType || data.agentDisplayName || data.agentName;
	const reply = data.last_assistant_message ?? data.response;
	const redactedReply = typeof reply === "string" ? stripPrivateData(reply) : "";
	const lastMsg = truncateText(redactedReply, 4e3);
	const body = {
		hookType: "subagent_stop",
		...captureAddress(data),
		timestamp: (/* @__PURE__ */ new Date()).toISOString(),
		data: {
			agent_id: agentId,
			agent_type: agentType,
			last_message: lastMsg
		}
	};
	sendObservation(withEventId(body, {}, {
		...body.data,
		last_message: redactedReply,
		stop_hook_active: data.stop_hook_active === true
	}, { stable: Boolean(data.agent_id || data.agentId) }), OBSERVE_TIMEOUT_MS);
});
//#endregion
export {};

//# sourceMappingURL=subagent-stop.mjs.map