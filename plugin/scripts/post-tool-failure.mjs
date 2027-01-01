#!/usr/bin/env node
import { captureAddress, runCaptureHook, sendObservation, shouldCaptureTool, truncateJson, truncateText, withEventId } from "./_capture.mjs";
//#region src/hooks/post-tool-failure.ts
const OBSERVE_TIMEOUT_MS = 3e3;
runCaptureHook((data) => {
	if (data.is_interrupt || data.isInterrupt) return;
	const toolName = data.tool_name ?? data.toolName;
	if (!shouldCaptureTool(toolName)) return;
	const toolInput = data.tool_input ?? data.toolArgs;
	const error = data.error ?? data.errorMessage;
	sendObservation(withEventId({
		hookType: "post_tool_failure",
		...captureAddress(data),
		timestamp: (/* @__PURE__ */ new Date()).toISOString(),
		data: {
			...typeof data.agent_id === "string" && data.agent_id ? { agent_id: data.agent_id } : {},
			...typeof data.agent_type === "string" && data.agent_type ? { agent_type: data.agent_type } : {},
			tool_name: toolName,
			tool_input: typeof toolInput === "string" ? truncateText(toolInput, 4e3) : truncateJson(toolInput ?? "", 4e3),
			error: typeof error === "string" ? truncateText(error, 4e3) : truncateJson(error ?? "", 4e3)
		}
	}, data), OBSERVE_TIMEOUT_MS);
});
//#endregion
export {};

//# sourceMappingURL=post-tool-failure.mjs.map