import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";

export function assertSupportedPlatform() {
  assert.notEqual(process.platform, "win32", "Native integration gates require macOS, Linux, or WSL2");
}

export function killProcess(pid) {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch {}
  try { process.kill(pid, "SIGKILL"); } catch {}
}

export function runCommand(executable, args, { env, cwd, children = new Set(), timeoutMs = 90_000 } = {}) {
  assertSupportedPlatform();
  return new Promise((done) => {
    const child = spawn(executable, args, { env, cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) children.add(child.pid);
    let output = "";
    let stdout = "";
    let timedOut = false;
    let error;
    child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; output += data; });
    child.stderr.on("data", (data) => { output += data; });
    const timer = setTimeout(() => {
      timedOut = true;
      output += `\nCommand timed out after ${timeoutMs}ms\n`;
      killProcess(child.pid);
    }, timeoutMs);
    child.on("error", (cause) => { error = cause.message; output += error; });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      children.delete(child.pid);
      done({ code, signal, timedOut, error, stdout, output });
    });
  });
}

export function assertCommandCompleted(result) {
  assert(!result.timedOut, result.output);
  assert(!result.error, result.error);
  assert.equal(result.signal, null, `Command terminated by ${result.signal}: ${result.output}`);
}

export function assertValidationRejected(result) {
  assertCommandCompleted(result);
  assert(Number.isInteger(result.code) && result.code > 0, `Expected a nonzero validator exit code, got ${result.code}: ${result.output}`);
}

/**
 * @typedef {{status: number | null, stdout?: string, stderr?: string, error?: Error}} QueryResult
 * @param {(file: string, args: string[], opts: import("node:child_process").SpawnSyncOptionsWithStringEncoding) => QueryResult} [run]
 */
export function windowsLeftovers(root, enginePort, run = spawnSync) {
  const ps = run("powershell.exe", [
    "-NoProfile", "-Command",
    [
      "$ErrorActionPreference = 'Stop'",
      "$env:PSModulePath = $PSHOME + '\\Modules'",
      `$root = '${root.replace(/'/g, "''")}'`,
      `$byPath = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like "*$root*" -or $_.ExecutablePath -like "*$root*") } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`,
      `$byPort = Get-NetTCPConnection -State Listen -LocalPort 3911,3913,${enginePort} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.OwningProcess) port:$($_.LocalPort)" }`,
      `@($byPath) + @($byPort) | Where-Object { $_ }`,
    ].join("; "),
  ], { encoding: "utf8", timeout: 45_000 });
  if (ps.error || ps.status !== 0) {
    throw new Error(`leftover process query failed (status ${ps.status}): ${ps.error?.message ?? (ps.stderr ?? "").slice(-400)}`);
  }
  return (ps.stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}
