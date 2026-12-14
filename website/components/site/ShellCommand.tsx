import { CopyButton } from "./client";
import s from "./ShellCommand.module.css";

export function ShellCommand({ command, label, className }: { command: string; label?: string; className?: string }) {
  const host = command.indexOf("https://");
  const split = command.indexOf("/", host === -1 ? 0 : host + "https://".length) + 1;
  return (
    <CopyButton
      key={command}
      text={command}
      label={label ?? `Copy ${command}`}
      labels={{ idle: "Copy", done: "Copied" }}
      className={`${s.command} ${className ?? ""}`}
    >
      <code className={command.startsWith("/") ? s.inApp : undefined}>{command.slice(0, split)}<wbr />{command.slice(split)}</code>
    </CopyButton>
  );
}
