import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createAgentMemoryAdapter } from "./adapters/agentmemory.js";
import { evidenceMode, evidenceReceipt } from "./adapters/evidence-local.js";
import { WorkspaceAdapter, workspaceMode, workspaceReceipt } from "./adapters/workspace.js";
import { fingerprint, repositoryRoot } from "./fingerprint.js";
import { commandText } from "./qa/command.js";
import { calendarEvidence } from "./qa/dolphinbench/calendar.js";
import { redact } from "./qa/llm.js";
import { ensureEngine, ensurePython, ensureRelease } from "./qa/dolphinbench/release.js";
import { startSandbox } from "./sandbox.js";
import type { Adapter, RankedDoc, Session } from "./types.js";

const JUDGE = "gpt-5.6-sol";
const PERSONA = "morgan";
const SMOKE_MESSAGES = 450;
const SMOKE_TEST = "018";
const MAX_PUBLISHED_TESTS = 600;
const workerPath = fileURLToPath(new URL("./qa/dolphinbench/worker.py", import.meta.url));

function isEvidenceMode(name?: string): name is "evidence" | "evidence-local" | "evidence-calendar" {
  return name === "evidence" || name === "evidence-local" || name === "evidence-calendar";
}

export function parseDolphinArgs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    adapter: { type: "string" },
    smoke: { type: "boolean", default: false },
    "retrieval-only": { type: "boolean" },
    "history-tokens": { type: "string" },
    k: { type: "string", default: "10" },
    out: { type: "string" },
  } });
  const k = Number(values.k);
  if (!Number.isInteger(k) || k < 1 || k > 100) throw new Error("--k must be an integer from 1 to 100");
  const historyTokens = values["history-tokens"] === undefined ? undefined : Number(values["history-tokens"]);
  if (historyTokens !== undefined && (!Number.isSafeInteger(historyTokens) || historyTokens < 1)) {
    throw new Error("--history-tokens must be a positive integer");
  }
  const mode = isEvidenceMode(values.adapter) ? values.adapter : workspaceMode(values.adapter);
  const retrievalOnly = values["retrieval-only"];
  if (values.smoke && retrievalOnly) throw new Error("Choose either --smoke or --retrieval-only");
  return { smoke: values.smoke, k, out: values.out, ...(historyTokens && { historyTokens }), ...(mode && { mode }), ...(retrievalOnly && { retrievalOnly }) };
}

export function azureOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("AZURE_OPENAI_ENDPOINT must be an HTTPS resource origin without credentials or a path");
  }
  return url.origin;
}

export function retrievedHistory(ranked: RankedDoc[], corpus: Map<string, Session>) {
  return ranked.map(({ sessionId, score }, i) => {
    const session = corpus.get(sessionId);
    if (!session || !Number.isFinite(score)) throw new Error("AgentMemory returned an invalid retrieval hit");
    return { ...session, rank: i + 1, score };
  });
}

export function superviseDolphinWorker(child: ChildProcess, controller = new AbortController()) {
  let interruptedBy: "SIGINT" | "SIGTERM" | undefined;
  let terminateTimer: NodeJS.Timeout | undefined;
  const terminate = () => {
    if (terminateTimer || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    terminateTimer = setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  };
  const interrupt = (signal: "SIGINT" | "SIGTERM") => {
    if (interruptedBy) return;
    interruptedBy = signal;
    controller.abort(new Error("DolphinBench interrupted by " + signal));
    terminate();
  };
  const onInterrupt = () => interrupt("SIGINT");
  const onTerminate = () => interrupt("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  return {
    signal: controller.signal,
    get interruptedBy() { return interruptedBy; },
    terminate,
    dispose() {
      clearTimeout(terminateTimer);
      process.removeListener("SIGINT", onInterrupt);
      process.removeListener("SIGTERM", onTerminate);
    },
  };
}

type Receipt = {
  questionId: string; status: "ok" | "error"; score: number | null; durationMs: number;
  coverage?: { sourceGroups: string[][]; returnedIds: string[] };
};

export function dolphinCoverage(receipts: Receipt[], k: number) {
  if (!receipts.length || new Set(receipts.map(r => r.questionId)).size !== receipts.length) {
    throw new Error("Expected distinct DolphinBench tasks");
  }
  let covered = 0;
  let total = 0;
  let all = 0;
  for (const row of receipts) {
    const coverage = row.coverage;
    if (row.status !== "ok" || !coverage?.sourceGroups.length || coverage.sourceGroups.some(ids => !ids.length)) {
      throw new Error("Missing DolphinBench evidence");
    }
    const ids = new Set(coverage.returnedIds);
    if (ids.size !== coverage.returnedIds.length || ids.size > k) throw new Error("Invalid DolphinBench ranking");
    const count = coverage.sourceGroups.filter(group => group.some(id => ids.has(id))).length;
    covered += count;
    total += coverage.sourceGroups.length;
    if (count === coverage.sourceGroups.length) all++;
  }
  return { k, covered, total, factCoverage: covered / total, all, allFactsRate: all / receipts.length };
}
type WorkerMessage =
  | { action: "ingest"; persona: string; history: Session[] }
  | { action: "retrieve"; persona: string; query: string; timestamp: string }
  | { action: "receipt"; receipt: Receipt };

async function run(args: string[]) {
  const { smoke, k, out, mode, retrievalOnly, historyTokens } = parseDolphinArgs(args);
  const pack = historyTokens ? (await import("./qa/dolphinbench/history.js")).packHistory : undefined;
  const keyless = smoke || retrievalOnly;
  const apiKey = keyless ? "" : process.env.AZURE_OPENAI_API_KEY;
  const endpoint = keyless ? "" : process.env.AZURE_OPENAI_ENDPOINT;
  if (!keyless && (!apiKey || !endpoint)) {
    throw new Error("Set AZURE_OPENAI_API_KEY and AZURE_OPENAI_ENDPOINT; the answerer and canonical judge share this Azure resource");
  }
  const origin = endpoint ? azureOrigin(endpoint) : null;
  const answer = retrievalOnly ? "retrieval-only" : smoke ? "dolphinbench-smoke-stub" : process.env.DOLPHINBENCH_ANSWER_MODEL ?? JUDGE;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, LANG: "C.UTF-8", PYTHONNOUSERSITE: "1",
    AZURE_OPENAI_ENDPOINT: origin ?? "", AZURE_OPENAI_API_KEY: apiKey ?? "",
    DOLPHINBENCH_JUDGE_BACKEND: "azure", DOLPHINBENCH_JUDGE_DEPLOYMENT: JUDGE,
    DOLPHINBENCH_JUDGE_REASONING_EFFORT: "medium",
  };
  const directory = resolve(out ?? "eval/reports/dolphinbench-" + new Date().toISOString().replace(/[:.]/g, "-"));
  const startedAt = new Date().toISOString();
  const release = ensureRelease();
  const python = ensurePython(release.path);
  const inProcess = isEvidenceMode(mode);
  if (!inProcess) {
    ensureEngine();
    execFileSync("npm", ["run", "build"], { cwd: repositoryRoot, stdio: "inherit" });
  }
  const invocationArgs = process.env.npm_lifecycle_event === "eval:dolphinbench:smoke" ? args.slice(1) : args;
  mkdirSync(dirname(directory), { recursive: true });
  mkdirSync(directory);
  const command = commandText(args, invocationArgs);
  const source = fingerprint(!inProcess);
  const planned = smoke ? 1 : MAX_PUBLISHED_TESTS;
  const selection = smoke ? { persona: PERSONA, historyMessages: SMOKE_MESSAGES, testId: SMOKE_TEST } : "all";
  const controller = new AbortController();
  const start = () => startSandbox(controller.signal);
  const agentmemoryAdapter: Adapter = mode === "evidence-calendar" ? calendarEvidence
    : inProcess ? evidenceMode(mode)!
    : mode ? new WorkspaceAdapter(mode, start) : createAgentMemoryAdapter(start);
  const manifest = { benchmark: "DolphinBench", startedAt, command, source, dataset: release.dataset, smoke, selection,
    ...(retrievalOnly && { scope: "retrieval-only" }),
    model: retrievalOnly ? null : { answer, judge: smoke ? null : JUDGE, judgeReasoning: smoke ? null : "medium", endpoint: origin },
    runtime: { python: execFileSync(python, ["--version"], { encoding: "utf8" }).trim(),
      pythonPackages: execFileSync(python, ["-m", "pip", "freeze", "--all"], { encoding: "utf8" }).trim().split("\n") },
    runner: { adapter: agentmemoryAdapter.name, ...workspaceReceipt(agentmemoryAdapter), ...evidenceReceipt(agentmemoryAdapter),
      ...(mode === "evidence-calendar" && {
        lexical: "Evidence index with bare-month query expansion, explicit local dates and adjacent days from the top k hits. Rerank up to 6 times k candidates. Check exact names, compound identifiers and dates in the top 2 times k messages.",
      }),
      ...(historyTokens && {
        historyTokens, encoding: "o200k_base", historyOrder: "chronological", historyFormat: "jsonl", historyPacking: "iso-basic-backfill-v1",
      }),
      k, maxAgentTurns: 12 }, planned };
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  const receiptsPath = join(directory, "receipts.ndjson");
  writeFileSync(receiptsPath, "");
  const child = spawn(python, [workerPath, release.path, directory, answer,
    ...(retrievalOnly ? ["--retrieval-only"] : smoke ? [PERSONA, String(SMOKE_MESSAGES), SMOKE_TEST] : [])],
    { cwd: release.path, env, stdio: ["pipe", "pipe", "inherit"] });
  const worker = superviseDolphinWorker(child, controller);
  const exited = once(child, "close");
  void exited.catch(() => {});
  child.stdin.on("error", () => {});
  const receipts: Receipt[] = [];
  let active: { persona: string; state: Awaited<ReturnType<typeof agentmemoryAdapter.init>>;
    corpus: Map<string, Session> } | undefined;
  let completed = false;
  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      const message = JSON.parse(line) as WorkerMessage;
      if (message.action === "receipt") {
        appendFileSync(receiptsPath, JSON.stringify(message.receipt) + "\n");
        receipts.push(message.receipt);
      } else if (worker.signal.aborted) {
        continue;
      } else if (message.action === "ingest") {
        if (active) await agentmemoryAdapter.teardown?.(active.state);
        active = undefined;
        const start = performance.now();
        // Each released history entry is a dated user message. Keep worker receipts unchanged.
        const sessions = inProcess && mode !== "evidence-calendar" ? message.history.map(session => ({
          ...session, turns: [{ role: "user", content: session.content }],
        })) : message.history;
        const state = await agentmemoryAdapter.init(sessions);
        active = { persona: message.persona, state, corpus: new Map(message.history.map((s) => [s.id, s])) };
        child.stdin.write(JSON.stringify({ durationMs: performance.now() - start, sessions: active.corpus.size }) + "\n");
      } else if (message.action === "retrieve" && active?.persona === message.persona) {
        const start = performance.now();
        try {
          const hits = await agentmemoryAdapter.query(message.query, active.state, k, message.timestamp);
          const items = retrievedHistory(hits, active.corpus);
          const result = pack && historyTokens ? pack(items, historyTokens) : { items };
          child.stdin.write(JSON.stringify({ ...result, durationMs: performance.now() - start }) + "\n");
        } catch (error) {
          child.stdin.write(JSON.stringify({ error: redact(error instanceof Error ? error.message : String(error)) }) + "\n");
        }
      } else {
        throw new Error("Unexpected DolphinBench worker message");
      }
    }
    const [code, signal] = await exited;
    if (code !== 0) throw new Error("DolphinBench worker stopped (" + (signal ?? code) + "); see " + directory);
    if (receipts.length !== planned) throw new Error("DolphinBench worker wrote " + receipts.length + " of " + planned + " receipts");
    completed = true;
  } catch (error) {
    if (!worker.signal.aborted) throw error;
  } finally {
    child.stdin.end();
    worker.terminate();
    try {
      await exited;
      if (active) await agentmemoryAdapter.teardown?.(active.state);
    } catch (error) {
      if (!worker.signal.aborted) throw error;
    } finally {
      worker.dispose();
      const interruptedBy = worker.interruptedBy;
      completed &&= !interruptedBy;
      const failed = receipts.filter((r) => r.status === "error").length;
      const passed = receipts.filter((r) => r.score === 1).length;
      const sorted = receipts.map((r) => r.durationMs).sort((a, b) => a - b);
      const comparable = completed && failed === 0 && !keyless && !historyTokens && source.revision !== null && !source.dirty;
      const valid = completed && failed === 0;
      const summary = { planned, recorded: receipts.length, failed, completed, comparable,
        ...(historyTokens && { historyTokens }),
        ...(retrievalOnly
          ? { scope: "retrieval-only", coverage: valid ? dolphinCoverage(receipts, k) : null }
          : { passed }),
        ...(interruptedBy ? { interruptedBy } : {}),
        accuracy: valid && !retrievalOnly ? passed / planned : null,
        medianTaskLatencyMs: sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null,
        finishedAt: new Date().toISOString() };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
      console.log((smoke ? "Keyless smoke (not comparable): " : "") + JSON.stringify(summary));
      console.log("DolphinBench receipts: " + directory);
      if (interruptedBy) process.exitCode = interruptedBy === "SIGINT" ? 130 : 143;
      else if ((smoke && completed && passed !== planned) || (retrievalOnly && !valid)) process.exitCode = 1;
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run(process.argv.slice(2)).catch((error: unknown) => {
    console.error(redact(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
