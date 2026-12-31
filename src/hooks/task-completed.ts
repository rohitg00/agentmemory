#!/usr/bin/env node
import { captureAddress, runCaptureHook, sendObservation, truncateText, withEventId } from "./_capture.js";

const OBSERVE_TIMEOUT_MS = 2000;

runCaptureHook((data) => {

  sendObservation(
    withEventId(
      {
        hookType: "task_completed",
        ...captureAddress(data),
        timestamp: new Date().toISOString(),
        data: {
          task_id: data.task_id,
          task_subject: data.task_subject,
          task_description: typeof data.task_description === "string"
            ? truncateText(data.task_description, 2000)
            : "",
          teammate_name: data.teammate_name,
          team_name: data.team_name,
        },
      },
      {},
      undefined,
      { stable: Boolean(data.task_id) },
    ),
    OBSERVE_TIMEOUT_MS,
  );
});
