#!/usr/bin/env node
import { captureAddress, runCaptureHook, sendObservation, withEventId } from "./_capture.js";

const OBSERVE_TIMEOUT_MS = 800;

runCaptureHook((data) => {
  const agentId = data.agent_id || data.agentName;
  const agentType = data.agent_type || data.agentDisplayName || data.agentName;

  sendObservation(
    withEventId(
      {
        hookType: "subagent_start",
        ...captureAddress(data),
        timestamp: new Date().toISOString(),
        data: {
          agent_id: agentId,
          agent_type: agentType,
        },
      },
      {},
      undefined,
      { stable: Boolean(data.agent_id) },
    ),
    OBSERVE_TIMEOUT_MS,
  );
});
