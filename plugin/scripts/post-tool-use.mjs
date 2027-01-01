#!/usr/bin/env node
import { captureAddress, captureOutputMax, runCaptureHook, sendObservation, shouldCaptureTool, truncateCaptureOutput, withEventId } from "./_capture.mjs";
//#region src/hooks/post-tool-use.ts
const OBSERVE_TIMEOUT_MS = 3e3;
runCaptureHook((data) => {
	const toolName = data.tool_name ?? data.toolName;
	if (!shouldCaptureTool(toolName, data.native_tool_name)) return;
	const toolInput = data.tool_input ?? data.toolArgs;
	const agent = {
		...typeof data.agent_id === "string" && data.agent_id ? { agent_id: data.agent_id } : {},
		...typeof data.agent_type === "string" && data.agent_type ? { agent_type: data.agent_type } : {}
	};
	const { imageData, cleanOutput } = extractImageData(toolOutput(data));
	const toolOutputText = truncateCaptureOutput(cleanOutput, captureOutputMax());
	sendObservation(withEventId({
		hookType: "post_tool_use",
		...captureAddress(data),
		timestamp: (/* @__PURE__ */ new Date()).toISOString(),
		data: {
			...agent,
			tool_name: toolName,
			tool_input: toolInput,
			tool_output: toolOutputText,
			...imageData ? { image_data: imageData } : {}
		}
	}, data, {
		...agent,
		tool_name: toolName,
		tool_input: toolInput,
		tool_output: toolOutputText,
		image_data: imageData
	}), OBSERVE_TIMEOUT_MS);
});
function toolOutput(data) {
	if (data.tool_response !== void 0) return data.tool_response;
	if (data.tool_output !== void 0) return data.tool_output;
	const result = data.tool_result ?? data.toolResult;
	if (typeof result === "object" && result !== null) {
		const obj = result;
		return obj.text_result_for_llm ?? obj.textResultForLlm ?? result;
	}
	return result;
}
function isBase64Image(val) {
	return typeof val === "string" && (val.startsWith("data:image/") || val.startsWith("iVBORw0KGgo") || val.startsWith("/9j/"));
}
function extractImageData(output) {
	if (isBase64Image(output)) return {
		imageData: output,
		cleanOutput: "[image data extracted]"
	};
	if (typeof output === "object" && output !== null && !Array.isArray(output)) {
		const obj = output;
		let imageData;
		const clean = {};
		for (const [key, val] of Object.entries(obj)) if (!imageData && isBase64Image(val)) {
			imageData = val;
			clean[key] = "[image data extracted]";
		} else clean[key] = val;
		return {
			imageData,
			cleanOutput: clean
		};
	}
	return {
		imageData: void 0,
		cleanOutput: output
	};
}
//#endregion
export {};

//# sourceMappingURL=post-tool-use.mjs.map