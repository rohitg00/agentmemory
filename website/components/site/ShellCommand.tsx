import { CopyButton } from "./client";
import s from "./ShellCommand.module.css";

export function ShellCommand({ command, label, className }: { command: string; label?: string; className?: string }) {
  const split = command.indexOf("/") + 1;
  return (
    <CopyButton
      key={command}
      text={command}
      label={label ?? `Copy ${command}`}
      labels={{ idle: "Copy", done: "Copied" }}
      className={`${s.command} ${className ?? ""}`}
    >
      <code>{command.slice(0, split)}<wbr />{command.slice(split)}</code>
    </CopyButton>
  );
}
