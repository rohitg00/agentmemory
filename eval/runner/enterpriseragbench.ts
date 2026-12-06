import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { VERSION } from "../../src/version.js";
import { fingerprint, repositoryRoot } from "./fingerprint.js";
import { commandText } from "./qa/command.js";
import { ensureEngine } from "./qa/dolphinbench/release.js";
import { startSandbox, type Sandbox } from "./sandbox.js";

const cache = join(repositoryRoot, "eval/data/enterpriseragbench");
const worker = fileURLToPath(new URL("./qa/enterpriseragbench/run.py", import.meta.url));
const scope = "enterpriseragbench";
const epoch = "1970-01-01T00:00:00.000Z";
const indexChars = 2048;
const titleChars = 250;
const retrievedDepth = 12;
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

export async function retrieve(sandbox: Sandbox, message: Request): Promise<number | string[]> {
  if (message.action === "import") {
    const memories = message.documents.map(({ id, title, content }) => {
      if (!validId.test(id)) throw new Error("Invalid EnterpriseRAG-Bench document ID");
      return {
        id: memoryPrefix + id, type: "fact", title: [...title].slice(0, titleChars).join("") || "Untitled",
        content: [...content].slice(0, indexChars).join("") || title || "Untitled",
        createdAt: epoch, updatedAt: epoch, strength: 7, project: scope, concepts: [], files: [], sessionIds: [],
      };
    });
    const result = await sandbox.request<{ memories: number }>("/import", {
      exportData: { version: VERSION, exportedAt: epoch, observations: {}, sessions: [], summaries: [], memories },
      strategy: "merge",
    });
    if (result.memories !== memories.length) throw new Error("AgentMemory imported fewer documents than requested");
    return result.memories;
  }
  if (message.action === "verify-index") {
    const { index } = await sandbox.request<{ index: { memoriesIndexed: number; bm25Incomplete: boolean } }>("/status");
    if (index.bm25Incomplete || index.memoriesIndexed !== message.documents) {
      throw new Error(`AgentMemory BM25 index is incomplete: ${index.memoriesIndexed} of ${message.documents} memories`);
    }
    return index.memoriesIndexed;
  }
  if (message.action !== "search") throw new Error("Unexpected EnterpriseRAG-Bench worker action");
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
    smoke: { type: "boolean" }, estimate: { type: "boolean" },
    "allow-paid": { type: "boolean" }, out: { type: "string" }, "reader-cache": { type: "string" },
  } });
  const offline = values.smoke || values.estimate;
  if ((values.smoke && values.estimate) || (offline && values["allow-paid"])) {
    throw new Error("Choose only one of --smoke, --estimate or --allow-paid");
  }
  if (offline && values["reader-cache"] !== undefined) {
    throw new Error("--reader-cache is only available for full runs");
  }
  const key = offline ? undefined : env.OPENAI_API_KEY;
  if (!offline && (!values["allow-paid"] || !key)) {
    throw new Error("Full runs require explicit budget approval: set OPENAI_API_KEY and pass --allow-paid");
  }
  const mode = values.smoke ? "smoke" : values.estimate ? "estimate" : "full";
  return { mode, out: values.out, key, readerCache: values["reader-cache"] } as const;
}

async function run(args: string[]) {
  const { mode, out: requestedOut, key, readerCache } = selectMode(args, process.env);
  const cacheArgs = readerCache === undefined ? [] : [resolve(readerCache)];
  if (cacheArgs.length && !statSync(cacheArgs[0], { throwIfNoEntry: false })?.isFile()) {
    throw new Error("--reader-cache must point to an existing reader-responses.ndjson file");
  }
  const out = resolve(requestedOut ?? join(repositoryRoot, "eval/reports",
    "enterpriseragbench-" + mode + "-" + new Date().toISOString().replace(/[:.]/g, "-")));
  mkdirSync(cache, { recursive: true });
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  ensureEngine(cache);
  const python = ensurePython();
  const source = fingerprint(true);
  const invokedArgs = process.env.npm_lifecycle_event === "eval:enterpriseragbench:smoke" ? args.slice(1) : args;
  const heapMiB = mode === "full" ? fullHeapMiB : undefined;
  writeFileSync(join(out, "runner.json"), JSON.stringify({ mode, command: commandText(args, invokedArgs), source,
    retrieval: { adapter: "agentmemory-http-bm25-import", indexChars, titleChars, retrievedDepth, heapMiB } }, null, 2) + "\n");
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("EnterpriseRAG-Bench interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const sandbox = await startSandbox(controller.signal, heapMiB);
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
      await sandbox.close();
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
