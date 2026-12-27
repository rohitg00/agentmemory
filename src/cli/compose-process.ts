import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

/**
 * On macOS, ask lsof for the process's text executable and accept only a
 * response explicitly associated with this PID. The `-d txt` filter limits
 * names to text descriptors (the process executable).
 */
export function readMacProcessExecutable(pid: number): string {
  return readMacProcessDescriptorPath(pid, "txt");
}

function readMacProcessDescriptorPath(pid: number, descriptor: "txt" | "cwd"): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  try {
    const output = execFileSync("lsof", ["-a", "-p", String(pid), "-d", descriptor, "-Fpn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    let matchedPid = false;
    for (const line of output.split(/\r?\n/)) {
      if (line.startsWith("p")) {
        if (line !== `p${pid}`) return "";
        matchedPid = true;
        continue;
      }
      if (matchedPid && line.startsWith("n")) {
        const path = line.slice(1);
        if (isAbsolute(path)) return path;
      }
    }
  } catch {
    // A missing lsof, exited process, or malformed response is not a match.
  }
  return "";
}

export function sameResolvedExecutable(actual: string, expected: string, windows = false): boolean {
  try {
    const actualPath = realpathSync(actual);
    const expectedPath = realpathSync(expected);
    return windows
      ? actualPath.toLowerCase() === expectedPath.toLowerCase()
      : actualPath === expectedPath;
  } catch {
    return false;
  }
}

export type ComposeProcessIdentity = "match" | "foreign" | "unknown";

export const BOOT_TOLERANCE_MS = 120_000;

export function writtenBeforeBoot(stateMtimeMs: number, nowMs: number, uptimeSeconds: number): boolean {
  if (!Number.isFinite(stateMtimeMs) || !Number.isFinite(uptimeSeconds) || uptimeSeconds <= 0) return false;
  return stateMtimeMs < nowMs - uptimeSeconds * 1000 - BOOT_TOLERANCE_MS;
}

export function classifyComposeProcess(
  inspected: { command: string; executable: string } | null,
  expected: { namespace: string; file: string; binPath: string },
  windows = false,
): ComposeProcessIdentity {
  if (!inspected || !inspected.command) return "unknown";
  const ownedCommand = inspected.command.includes("compose --namespace") &&
    inspected.command.includes(expected.namespace) &&
    inspected.command.includes(expected.file);
  if (!ownedCommand) return "foreign";
  if (inspected.executable && sameResolvedExecutable(inspected.executable, expected.binPath, windows)) return "match";
  return "unknown";
}

export function inspectWindowsProcess(
  pid: number,
  run: (file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string = execFileSync,
): { command: string; executable: string } | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    // Search only Windows' own modules: a short-lived PowerShell otherwise reads
    // every installed one each time, over 20 s with Az or AWS Tools present.
    const script = [
      "$env:PSModulePath = $PSHOME + '\\Modules'",
      `$process = CimCmdlets\\Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop`,
      "if ($process) { @{ command = $process.CommandLine; executable = $process.ExecutablePath } | Microsoft.PowerShell.Utility\\ConvertTo-Json -Compress }",
    ].join("; ");
    // Cold Windows runners can take over 30 s. Leave time for compose::status within the 60 s start gate.
    const result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 45_000,
    });
    const { command, executable } = JSON.parse(result.trim());
    if (typeof command !== "string" || typeof executable !== "string") return null;
    return { command, executable };
  } catch {
    return null;
  }
}

export function readUnixProcessExecutable(pid: number, os: "darwin" | "linux"): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  if (os === "darwin") return readMacProcessExecutable(pid);
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return "";
  }
}

export function readUnixProcessCwd(pid: number, os: "darwin" | "linux"): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  if (os === "darwin") return readMacProcessDescriptorPath(pid, "cwd");
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return "";
  }
}

export function readLinuxProcessArgv(pid: number): string[] | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    if (args.at(-1) === "") args.pop();
    return args.length > 0 ? args : undefined;
  } catch {
    return undefined;
  }
}
