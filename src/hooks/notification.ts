#!/usr/bin/env node
import { captureAddress, runCaptureHook, sendObservation, withEventId } from "./_capture.js";

const OBSERVE_TIMEOUT_MS = 2000;

runCaptureHook((data) => {
  const notificationType = data.notification_type ?? data.notificationType;
  if (notificationType !== "permission_prompt") return;

  const promptId = [data.prompt_id, data.promptId].find((v) => typeof v === "string" && v.length > 0);
  const body = {
    hookType: "notification",
    ...captureAddress(data),
    timestamp: new Date().toISOString(),
    data: {
      notification_type: notificationType,
      title: data.title,
      message: data.message,
    },
  };
  sendObservation(
    withEventId(
      body,
      {},
      { ...body.data, prompt_id: promptId, agent_id: data.agent_id },
      { stable: promptId !== undefined },
    ),
    OBSERVE_TIMEOUT_MS,
  );
});
