// Text an agent's own harness puts in the user's turn: command output, background task notices, messages from other agents.
// Nobody typed it, so it is neither a prompt nor a session name.
export const HARNESS_TEXT =
  /^(?:(?:Another Claude session sent a message(?: while you were working)?:\s*)?<(?:agent-message|teammate-message|cross-session-message)(?=[\s>])|<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|task-notification|system-reminder|ci-monitor-event|scheduled-task)(?=[\s>])|\[[A-Z -]+ - NOT USER INPUT\]|\[Request interrupted)/;
