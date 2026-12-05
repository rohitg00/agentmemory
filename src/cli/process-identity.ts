import { existsSync } from "node:fs";
import { isAbsolute, relative } from "node:path";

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

function firstCommandToken(command: string): string {
  const match = command.trim().match(/^"([^"]*)"|^(\S+)/);
  return match?.[1] ?? match?.[2] ?? "";
}

export function programName(inspected: InspectedProcess): string {
  const source = (inspected.executable || firstCommandToken(inspected.command) || "").replace(/ \(deleted\)$/, "");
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
const OPTION_WITH_VALUE = /^(--import|--require|-r|--loader|--experimental-loader|--conditions|-C|--env-file|--title)$/;
const INSTALLED_ENTRY = /^"?(.+?(?:[\\/]@agentmemory[\\/]agentmemory[\\/]dist[\\/](?:index|cli)\.mjs|[\\/]agentmemory(?:\.cmd|\.js|\.mjs)?))"?(?=\s|$)/i;

function scriptOperand(inspected: InspectedProcess): string {
  let rest = inspected.command.trimStart();
  if (inspected.executable && rest.startsWith(inspected.executable)) rest = rest.slice(inspected.executable.length);
  else if (rest.startsWith('"')) rest = rest.slice(rest.indexOf('"', 1) + 1);
  else rest = rest.replace(/^\S+/, "");
  for (;;) {
    rest = rest.trimStart();
    const option = rest.match(/^-\S*/)?.[0];
    if (!option) return rest;
    rest = rest.slice(option.length);
    if (OPTION_WITH_VALUE.test(option)) rest = rest.trimStart().replace(/^("[^"]*"|\S+)/, "");
  }
}

function operandIs(operand: string, path: string): boolean {
  return [path, `"${path}"`].some((form) => operand === form || operand.startsWith(`${form} `));
}

export function classifyWorkerProcess(
  inspected: InspectedProcess | null,
  entryPaths: readonly string[],
  exists: (path: string) => boolean = existsSync,
): ProcessIdentity {
  if (!inspected || !inspected.command) return "unknown";
  if (!JS_RUNTIME.test(programName(inspected).toLowerCase())) return "foreign";
  const operand = scriptOperand(inspected);
  if (entryPaths.some((entry) => operandIs(operand, entry))) return "owned";
  const cwd = inspected.cwd;
  if (cwd && entryPaths.some((entry) => {
    const fromCwd = relative(cwd, entry);
    return !isAbsolute(fromCwd) && (operandIs(operand, fromCwd) || operandIs(operand, `./${fromCwd}`));
  })) return "owned";
  const installed = operand.match(INSTALLED_ENTRY)?.[1];
  return installed && isAbsolute(installed) && exists(installed) ? "owned" : "unknown";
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
