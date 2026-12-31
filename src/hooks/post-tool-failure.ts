#!/usr/bin/env node
import {
  captureAddress,
  runCaptureHook,
  sendObservation,
  shouldCaptureTool,
  truncateJson,
  truncateText,
  withEventId,
} from "./_capture.js";

const OBSERVE_TIMEOUT_MS = 3000;

runCaptureHook((data) => {
  if (data.is_interrupt || data.isInterrupt) return;

  const toolName = data.tool_name ?? data.toolName;
  if (!shouldCaptureTool(toolName)) return;

  const toolInput = data.tool_input ?? data.toolArgs;
  const error = data.error ?? data.errorMessage;

  sendObservation(
    withEventId(
      {
        hookType: "post_tool_failure",
        ...captureAddress(data),
        timestamp: new Date().toISOString(),
        data: {
          ...(typeof data.agent_id === "string" && data.agent_id ? { agent_id: data.agent_id } : {}),
          ...(typeof data.agent_type === "string" && data.agent_type ? { agent_type: data.agent_type } : {}),
          tool_name: toolName,
          tool_input:
            typeof toolInput === "string"
              ? truncateText(toolInput, 4000)
              : truncateJson(toolInput ?? "", 4000),
          error:
            typeof error === "string"
              ? truncateText(error, 4000)
              : truncateJson(error ?? "", 4000),
        },
      },
      data,
    ),
    OBSERVE_TIMEOUT_MS,
  );
});
