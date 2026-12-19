// Text an agent's own harness puts in the user's turn: command output, background task notices,
// subagent reports, skill files. Nobody typed it, so it is neither a prompt nor a session name.
export const HARNESS_TEXT =
  /^(?:<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|task-notification|agent-message|system-reminder|ci-monitor-event|cross-session-message|scheduled-task)(?=[\s>])|\[Request interrupted|This session is being continued from a previous conversation|Base directory for this skill:)/;
