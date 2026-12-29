import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { VERSION } from "../../src/version.js";
import { evidenceAdapter } from "./adapters/evidence.js";
import { rankWindows } from "./adapters/evidence-windows.js";
import { WorkspaceAdapter, workspaceMode, workspaceReceipt, type WorkspaceCorpus, type WorkspaceMode } from "./adapters/workspace.js";
import { fingerprint, repositoryRoot } from "./fingerprint.js";
import { commandText } from "./qa/command.js";
import { ensureEngine } from "./qa/dolphinbench/release.js";
import { startSandbox, type Sandbox } from "./sandbox.js";
import type { Session } from "./types.js";

const cache = join(repositoryRoot, "eval/data/enterpriseragbench");
const worker = fileURLToPath(new URL("./qa/enterpriseragbench/run.py", import.meta.url));
const scope = "enterpriseragbench";
const epoch = "1970-01-01T00:00:00.000Z";
const indexChars = 2048;
const titleChars = 250;
const retrievedDepth = 12;
const windowCandidates = 100;
const fullHeapMiB = 12288;
const memoryPrefix = "mem_";
const validId = /^dsid_[a-f0-9]{20,32}$/;

interface Document {
  id: string;
  title: string;
  content: string;
}

type Request = { action: "import"; documents: Document[] } | { action: "search"; question: string } |
  { action: "verify-index"; documents: number };

// The worker can replace canonical IDs across batches. Build once after the final import.
export class EvidenceCorpus {
  private readonly documents = new Map<string, Session>();
  private index?: Awaited<ReturnType<typeof evidenceAdapter.init>>;

  constructor(private readonly windows = false) {}

  async add(sessions: Session[]) {
    if (this.index) throw new Error("EnterpriseRAG-Bench import after verification");
    for (const session of sessions) this.documents.set(session.id, session);
  }

  async verify(expected: number) {
    if (!expected || expected !== this.documents.size) throw new Error("Unexpected evidence import count");
    this.index ??= await evidenceAdapter.init([...this.documents.values()]);
    return expected;
  }

  async query(question: string, k: number) {
    if (!this.index) throw new Error("EnterpriseRAG-Bench index is not verified");
    const depth = this.windows ? Math.max(k, windowCandidates) : k;
    const hits = await evidenceAdapter.query(question, this.index, depth);
    if (hits.length > depth || new Set(hits.map(hit => hit.sessionId)).size !== hits.length ||
        hits.some(hit => !this.documents.has(hit.sessionId) || !Number.isFinite(hit.score))) {
      throw new Error("Invalid EnterpriseRAG-Bench evidence ranking");
    }
    return this.windows ? rankWindows(question, hits).slice(0, k) : hits;
  }

  async close() {
    if (this.index) await evidenceAdapter.teardown?.(this.index);
    this.index = undefined;
    this.documents.clear();
  }
}

export async function retrieve(sandbox: Sandbox | WorkspaceCorpus | EvidenceCorpus, message: Request): Promise<number | string[]> {
  if (message.action === "import") {
    const memories = message.documents.map(({ id, title, content }) => {
      if (!validId.test(id)) throw new Error("Invalid EnterpriseRAG-Bench document ID");
      return {
        id: memoryPrefix + id, type: "fact", title: [...title].slice(0, titleChars).join("") || "Untitled",
        content: [...content].slice(0, indexChars).join("") || title || "Untitled",
        createdAt: epoch, updatedAt: epoch, strength: 7, project: scope, concepts: [], files: [], sessionIds: [],
      };
    });
    if ("add" in sandbox) {
      await sandbox.add(memories.map(m => ({
        id: m.id.slice(memoryPrefix.length), content: m.title + "\n" + m.content,
      })), true);
      return memories.length;
    }
    const result = await sandbox.request<{ memories: number }>("/import", {
      exportData: { version: VERSION, exportedAt: epoch, observations: {}, sessions: [], summaries: [], memories },
      strategy: "merge",
    });
    if (result.memories !== memories.length) throw new Error("AgentMemory imported fewer documents than requested");
    return result.memories;
  }
  if (message.action === "verify-index") {
    if ("verify" in sandbox) return sandbox.verify(message.documents);
    const { index } = await sandbox.request<{ index: { memoriesIndexed: number; bm25Incomplete: boolean } }>("/status");
    if (index.bm25Incomplete || index.memoriesIndexed !== message.documents) {
      throw new Error(`AgentMemory BM25 index is incomplete: ${index.memoriesIndexed} of ${message.documents} memories`);
    }
    return index.memoriesIndexed;
  }
  if (message.action !== "search") throw new Error("Unexpected EnterpriseRAG-Bench worker action");
  if ("query" in sandbox) return (await sandbox.query(message.question, retrievedDepth)).map(hit => hit.sessionId);
  const result = await sandbox.request<{ results: { obsId: string }[] }>("/search", {
    query: message.question, project: scope, targetLayer: "memory", format: "compact", limit: retrievedDepth,
  });
  const ids = result.results.map(({ obsId }) => {
    if (!obsId?.startsWith(memoryPrefix) || !validId.test(obsId.slice(memoryPrefix.length))) {
      throw new Error("AgentMemory returned an invalid EnterpriseRAG-Bench ID");
    }
    return obsId.slice(memoryPrefix.length);
  });
  return [...new Set(ids)];
}

function ensurePython(): string {
  const venv = join(cache, "venv");
  const python = join(venv, "bin/python");
  const ready = join(venv, ".ready-v1");
  if (!existsSync(ready)) {
    execFileSync("python3", ["-m", "venv", venv], { stdio: "inherit" });
    execFileSync(python, ["-m", "pip", "--disable-pip-version-check", "install", "-q",
      "openai==2.26.0", "tiktoken==0.12.0"], { stdio: "inherit" });
    writeFileSync(ready, "");
  }
  return python;
}

export function selectMode(args: string[], env: NodeJS.ProcessEnv) {
  const { values } = parseArgs({ args, options: {
    adapter: { type: "string" },
    smoke: { type: "boolean" }, estimate: { type: "boolean" }, "retrieval-only": { type: "boolean" },
    "allow-paid": { type: "boolean" }, out: { type: "string" }, "reader-cache": { type: "string" },
  } });
  const modes = (["smoke", "estimate", "retrieval-only"] as const).filter(name => values[name]);
  const offline = modes.length > 0;
  if (modes.length > 1 || (offline && values["allow-paid"])) {
    throw new Error("Choose only one of --smoke, --estimate, --retrieval-only or --allow-paid");
  }
  if (offline && values["reader-cache"] !== undefined) {
    throw new Error("--reader-cache is only available for full runs");
  }
  const key = offline ? undefined : env.OPENAI_API_KEY;
  if (!offline && (!values["allow-paid"] || !key)) {
    throw new Error("Full runs require explicit budget approval: set OPENAI_API_KEY and pass --allow-paid");
  }
  const selected = modes.at(0) ?? "full";
  const mode = selected === "retrieval-only" ? "retrieval" : selected;
  const adapter: WorkspaceMode | "evidence" | "evidence-window" | undefined =
    values.adapter === "evidence" || values.adapter === "evidence-window" ? values.adapter : workspaceMode(values.adapter);
  if (mode === "full" && (adapter === "evidence" || adapter === "evidence-window")) {
    throw new Error("The in-process evidence index supports --smoke, --estimate or --retrieval-only. Full runs need a server adapter.");
  }
  return { mode, out: values.out, key, readerCache: values["reader-cache"], ...(adapter && { adapter } as const) } as const;
}

async function run(args: string[]) {
  const { mode, out: requestedOut, key, readerCache, adapter } = selectMode(args, process.env);
  const cacheArgs = readerCache === undefined ? [] : [resolve(readerCache)];
  if (cacheArgs.length && !statSync(cacheArgs[0], { throwIfNoEntry: false })?.isFile()) {
    throw new Error("--reader-cache must point to an existing reader-responses.ndjson file");
  }
  const out = resolve(requestedOut ?? join(repositoryRoot, "eval/reports",
    "enterpriseragbench-" + mode + "-" + new Date().toISOString().replace(/[:.]/g, "-")));
  mkdirSync(cache, { recursive: true });
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  const windows = adapter === "evidence-window";
  const inProcess = windows || adapter === "evidence";
  if (!inProcess) ensureEngine(cache);
  const python = ensurePython();
  const source = fingerprint(!inProcess);
  const invokedArgs = process.env.npm_lifecycle_event === "eval:enterpriseragbench:smoke" ? args.slice(1) : args;
  const heapMiB = (mode === "full" || mode === "retrieval") && !inProcess ? fullHeapMiB : undefined;
  const controller = new AbortController();
  const start = () => startSandbox(controller.signal, heapMiB);
  const live = adapter && !inProcess ? new WorkspaceAdapter(adapter, start) : undefined;
  const name = windows ? "agentmemory-evidence-window" : inProcess ? evidenceAdapter.name
    : live?.name ?? "agentmemory-http-bm25-import";
  writeFileSync(join(out, "runner.json"), JSON.stringify({ mode, command: commandText(args, invokedArgs), source,
    retrieval: { adapter: name, ...(live && workspaceReceipt(live)), ...(windows && { windowCandidates }),
      indexChars, titleChars, retrievedDepth, heapMiB } }, null, 2) + "\n");
  const interrupt = () => controller.abort(new Error("EnterpriseRAG-Bench interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const sandbox = inProcess ? new EvidenceCorpus(windows) : live ? await live.init([]) : await start();
    try {
      const child = spawn(python, [worker, mode, cache, out, String(titleChars), String(indexChars), ...cacheArgs], {
        cwd: out, stdio: ["pipe", "pipe", "inherit"], signal: controller.signal,
        env: { PATH: process.env.PATH, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1",
          ...(key ? { OPENAI_API_KEY: key, LLM_API_KEY: key } : {}) },
      });
      const exited = once(child, "close");
      void exited.catch(() => {});
      child.stdin.on("error", () => {});
      try {
        for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
          const reply = await retrieve(sandbox, JSON.parse(line) as Request);
          child.stdin.write(JSON.stringify(reply) + "\n");
        }
        const [code] = await exited;
        if (code !== 0) throw new Error("EnterpriseRAG-Bench worker failed; inspect " + out);
      } finally {
        child.stdin.end();
        child.kill();
        await exited.catch(() => {});
      }
    } finally {
      if ("close" in sandbox) await sandbox.close();
      else await live!.close();
    }
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
  console.log("EnterpriseRAG-Bench artifacts: " + out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
