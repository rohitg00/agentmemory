export const GATE_NOTES: Record<string, string> = {
  install: "npm pack, then install the tarball into an empty prefix and record its sha256",
  dedup: "SIGKILL the engine and CLI, restart, replay the event twice: stored once",
  vectors: "SIGKILL before the first checkpoint, restart: 0 inputs re-embedded",
  offline: "stop the server, run hooks into capture-spool, restart: spool drained to 0",
  deadletter: "SIGKILL, restart: the failed capture is still a dead letter, then retries through POST /capture/retry",
};

export const GATE_SOURCE = "https://github.com/rohitg00/agentmemory/blob/main/scripts/release-gate/run.mjs";
export const GATE_WORKFLOW = "https://github.com/rohitg00/agentmemory/blob/main/.github/workflows/release-gate.yml";
