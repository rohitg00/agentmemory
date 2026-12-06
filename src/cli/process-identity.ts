import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export type ProcessIdentity = "owned" | "foreign" | "unknown";

export interface InspectedProcess {
  command: string;
  executable: string;
  cwd?: string;
  argv?: string[];
  flattened?: boolean;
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
  return name === "iii" ? "owned" : "foreign";
}

const JS_RUNTIME = /^(node|nodejs|bun|tsx)(\d[\w.-]*)?$/;
const OPTION_WITH_VALUE = /^(--import|--require|-r|--loader|--experimental-loader|--conditions|-C|--env-file|--title)$/;
const INLINE_EXECUTION = /^(-e|-p|--eval|--print)(=|$)/;
const INSTALLED_ENTRY = /[\\/]@agentmemory[\\/]agentmemory[\\/]dist[\\/](?:index|cli)\.mjs$/;

export function splitWindowsCommandLine(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === "\\") {
      let count = 0;
      while (command[i + count] === "\\") count++;
      if (command[i + count] === '"') {
        current += "\\".repeat(Math.floor(count / 2));
        if (count % 2 === 1) {
          current += '"';
          i += count;
        } else {
          i += count - 1;
        }
      } else {
        current += "\\".repeat(count);
        i += count - 1;
      }
      started = true;
    } else if (char === '"') {
      if (quoted && command[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        quoted = !quoted;
      }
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
  const split = inspected.flattened
    ? (text: string) => text.split(/\s+/).filter(Boolean)
    : splitWindowsCommandLine;
  const command = inspected.command.trimStart();
  const executable = inspected.executable;
  if (executable && command.startsWith(executable) && /^(\s|$)/.test(command.slice(executable.length))) {
    return [executable, ...split(command.slice(executable.length))];
  }
  return split(command);
}

function scriptIndex(argv: readonly string[]): number {
  let index = 1;
  while (index < argv.length && argv[index]!.startsWith("-")) {
    index += OPTION_WITH_VALUE.test(argv[index]!) ? 2 : 1;
  }
  return index;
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
  const argv = processArgv(inspected);
  const index = scriptIndex(argv);
  const runtimeOptions = argv.slice(1, index);
  if (runtimeOptions.some((option) => INLINE_EXECUTION.test(option))) return "foreign";
  if (index >= argv.length) return "unknown";
  const cwd = inspected.cwd;
  const locate = (operand: string) => (isAbsolute(operand) || cwd ? resolve(cwd ?? "", operand) : null);
  let script = locate(argv[index]!);
  if (inspected.flattened && !inspected.argv?.length) {
    const optionMayHoldSpaces = runtimeOptions.some((option) => OPTION_WITH_VALUE.test(option) || option.includes("="));
    const starts = optionMayHoldSpaces ? argv.slice(index).map((_, offset) => index + offset) : [index];
    const readings = new Set<string>();
    for (const start of starts) {
      for (let end = start; end < argv.length; end++) {
        const path = locate(argv.slice(start, end + 1).join(" "));
        if (path && resolveFile(path)) readings.add(path);
      }
    }
    if (readings.size > 1) return "unknown";
    script = [...readings][0] ?? script;
  }
  if (!script) return "unknown";
  const real = resolveFile(script);
  const candidates = real ? [script, real] : [script];
  if (entryPaths.some((entry) => candidates.some((candidate) => samePath(resolve(entry), candidate)))) return "owned";
  return real && INSTALLED_ENTRY.test(real) ? "owned" : "foreign";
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
  const engineSet = new Set(enginePids);
  for (const pid of new Set([...workerSet, ...engineSet])) {
    if (!probes.alive(pid)) continue;
    const inspected = probes.inspect(pid);
    const worker = workerSet.has(pid) ? classifyWorkerProcess(inspected, probes.workerEntryPaths) : null;
    const engine = engineSet.has(pid) ? classifyEngineProcess(inspected) : null;
    if (worker === "owned") {
      plan.workers.push(pid);
      continue;
    }
    if (engine === "owned") {
      plan.engines.push(pid);
      continue;
    }
    const identity: ProcessIdentity = worker === "unknown" || engine === "unknown" ? "unknown" : "foreign";
    const role = worker === "unknown" || (worker !== null && engine !== "unknown") ? "worker" : "engine";
    if (mayStopProcess(identity, force)) (role === "worker" ? plan.workers : plan.engines).push(pid);
    else plan.refused.push({ pid, role, identity, label: processLabel(inspected) });
  }
  return plan;
}

export type EngineRecheck =
  | { kind: "stop" }
  | { kind: "gone" }
  | { kind: "refused"; target: SignalTarget };

export function recheckEngine(
  pid: number,
  force: boolean,
  probes: Pick<SignalPlanProbes, "alive" | "inspect">,
): EngineRecheck {
  if (!probes.alive(pid)) return { kind: "gone" };
  const inspected = probes.inspect(pid);
  const identity = classifyEngineProcess(inspected);
  if (mayStopProcess(identity, force)) return { kind: "stop" };
  return { kind: "refused", target: { pid, role: "engine", identity, label: processLabel(inspected) } };
}

export function describeRefusedTargets(targets: readonly SignalTarget[]): string {
  return targets
    .map((target) =>
      `  pid ${target.pid}  ${target.label}  (${target.identity === "foreign" ? `not the agentmemory ${target.role}` : `${target.role} identity could not be verified`})`,
    )
    .join("\n");
}
