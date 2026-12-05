import { isAbsolute, resolve } from "node:path";

export type ProcessIdentity = "owned" | "foreign" | "unknown";

export interface InspectedProcess {
  command: string;
  executable: string;
  cwd?: string;
}

export interface SignalTarget {
  pid: number;
  role: "engine" | "worker";
  identity: ProcessIdentity;
  label: string;
}

function commandTokens(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2] ?? "");
}

export function programName(inspected: InspectedProcess): string {
  const source = (inspected.executable || commandTokens(inspected.command)[0] || "").replace(/ \(deleted\)$/, "");
  const base = source.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.exe$/i, "");
}

export function processLabel(inspected: InspectedProcess | null): string {
  if (!inspected) return "unknown process";
  return programName(inspected) || "unknown process";
}

export function classifyEngineProcess(inspected: InspectedProcess | null): ProcessIdentity {
  if (!inspected || (!inspected.command && !inspected.executable)) return "unknown";
  const name = programName(inspected).toLowerCase();
  return name === "iii" || name.startsWith("iii-") ? "owned" : "foreign";
}

const JS_RUNTIME = /^(node|nodejs|bun|tsx)(\d[\w.-]*)?$/;
const PACKAGE_ENTRY = /[\\/]@agentmemory[\\/]agentmemory[\\/]dist[\\/](index|cli)\.mjs$/;
const PACKAGE_BIN = /^agentmemory(\.cmd|\.js|\.mjs)?$/i;

function isWorkerScript(token: string, entryPaths: readonly string[]): boolean {
  if (entryPaths.includes(token) || PACKAGE_ENTRY.test(token)) return true;
  return PACKAGE_BIN.test(token.split(/[\\/]/).pop() ?? "");
}

export function classifyWorkerProcess(
  inspected: InspectedProcess | null,
  entryPaths: readonly string[],
): ProcessIdentity {
  if (!inspected || !inspected.command) return "unknown";
  if (!JS_RUNTIME.test(programName(inspected).toLowerCase())) return "foreign";
  const scripts = commandTokens(inspected.command)
    .slice(1)
    .map((token) => (inspected.cwd && !isAbsolute(token) && /\.(m?js|ts)$/.test(token) ? resolve(inspected.cwd, token) : token));
  return scripts.some((token) => isWorkerScript(token, entryPaths)) ? "owned" : "unknown";
}

export function mayStopProcess(identity: ProcessIdentity, force: boolean): boolean {
  if (identity === "owned") return true;
  return identity === "unknown" && force;
}

export interface SignalPlanProbes {
  alive: (pid: number) => boolean;
  inspect: (pid: number) => InspectedProcess | null;
  workerEntryPaths: readonly string[];
}

export interface SignalPlan {
  engines: number[];
  workers: number[];
  refused: SignalTarget[];
}

export function planSignalTargets(
  enginePids: Iterable<number>,
  workerPids: Iterable<number>,
  force: boolean,
  probes: SignalPlanProbes,
): SignalPlan {
  const plan: SignalPlan = { engines: [], workers: [], refused: [] };
  const workerSet = new Set(workerPids);
  const targets = [
    ...[...workerSet].map((pid) => ({ pid, role: "worker" as const })),
    ...[...new Set(enginePids)].filter((pid) => !workerSet.has(pid)).map((pid) => ({ pid, role: "engine" as const })),
  ];
  for (const { pid, role } of targets) {
    if (!probes.alive(pid)) continue;
    const inspected = probes.inspect(pid);
    const identity = role === "engine"
      ? classifyEngineProcess(inspected)
      : classifyWorkerProcess(inspected, probes.workerEntryPaths);
    if (!mayStopProcess(identity, force)) plan.refused.push({ pid, role, identity, label: processLabel(inspected) });
    else if (role === "worker") plan.workers.push(pid);
    else plan.engines.push(pid);
  }
  return plan;
}

export function describeRefusedTargets(targets: readonly SignalTarget[]): string {
  return targets
    .map((target) =>
      `  pid ${target.pid}  ${target.label}  (${target.identity === "foreign" ? `not the agentmemory ${target.role}` : `${target.role} identity could not be verified`})`,
    )
    .join("\n");
}
