import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export type ProcessIdentity = "owned" | "foreign" | "unknown";

export interface InspectedProcess {
  command: string;
  executable: string;
  cwd?: string;
  argv?: string[];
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
const INSTALLED_ENTRY = /[\\/]@agentmemory[\\/]agentmemory[\\/]dist[\\/](?:index|cli)\.mjs$/;

export function splitCommandLine(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const char of command) {
    if (char === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

function processArgv(inspected: InspectedProcess): string[] {
  if (inspected.argv?.length) return inspected.argv;
  const command = inspected.command.trimStart();
  const executable = inspected.executable;
  if (executable && command.startsWith(executable) && /^(\s|$)/.test(command.slice(executable.length))) {
    return [executable, ...splitCommandLine(command.slice(executable.length))];
  }
  return splitCommandLine(command);
}

function scriptOperand(argv: readonly string[]): string | null {
  let index = 1;
  while (index < argv.length && argv[index]!.startsWith("-")) {
    index += OPTION_WITH_VALUE.test(argv[index]!) ? 2 : 1;
  }
  return argv[index] ?? null;
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function realFile(path: string): string | null {
  try {
    const real = realpathSync(path);
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

export function classifyWorkerProcess(
  inspected: InspectedProcess | null,
  entryPaths: readonly string[],
  resolveFile: (path: string) => string | null = realFile,
): ProcessIdentity {
  if (!inspected || !inspected.command) return "unknown";
  if (!JS_RUNTIME.test(programName(inspected).toLowerCase())) return "foreign";
  const operand = scriptOperand(processArgv(inspected));
  if (!operand) return "unknown";
  if (!isAbsolute(operand) && !inspected.cwd) return "unknown";
  const script = resolve(inspected.cwd ?? "", operand);
  const real = resolveFile(script);
  const candidates = real ? [script, real] : [script];
  if (entryPaths.some((entry) => candidates.some((candidate) => samePath(resolve(entry), candidate)))) return "owned";
  return real && INSTALLED_ENTRY.test(real) ? "owned" : "unknown";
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
