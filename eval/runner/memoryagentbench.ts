import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { installIiiArchive } from "../../src/cli/engine-install.js";
import { III_PINNED_VERSION } from "../../src/version.js";
import { adapters } from "./cli.js";
import { enginePath, repositoryRoot } from "./fingerprint.js";
import { commandText } from "./qa/command.js";
import { chatClientFromEnv, createChatClient } from "./qa/llm.js";
import { LONGMEM_JUDGE, SUMMARY_JUDGE, mabMockReply, memoryAgentBench } from "./qa/memoryagentbench/benchmark.js";
import { evaluatorWorker, loadMab, runtimePython, UPSTREAM } from "./qa/memoryagentbench/data.js";
import { startMockServer } from "./qa/mock-server.js";
import { runQa } from "./qa/pipeline.js";

function prepareLive() {
  execFileSync("npm", ["run", "build"], { cwd: repositoryRoot, stdio: "inherit" });
  const binPath = enginePath();
  if (process.env.AGENTMEMORY_EVAL_III || existsSync(binPath)) return;
  const arch = { x64: "x86_64", arm64: "aarch64", arm: "armv7" }[process.arch as string];
  const target = process.platform === "darwin" ? "apple-darwin"
    : process.platform === "linux" ? "unknown-linux-" + (process.arch === "arm" ? "gnueabihf" : "gnu") : null;
  if (!arch || !target) throw new Error("The live benchmark requires a supported POSIX iii-engine binary");
  const asset = "iii-" + arch + "-" + target + ".tar.gz";
  const releaseUrl = "https://github.com/iii-hq/iii/releases/download/iii/v" + III_PINNED_VERSION + "/" + asset;
  const result = installIiiArchive({ sh: "sh", releaseUrl, version: III_PINNED_VERSION, asset, binDir: dirname(binPath), binPath });
  if (!result.ok) throw new Error("Could not install the pinned iii-engine: " + result.detail);
}

const argv = process.argv.slice(2);
const { values } = parseArgs({ args: argv, options: {
  adapter: { type: "string", default: "agentmemory" }, k: { type: "string", default: "10" },
  limit: { type: "string" }, stratify: { type: "string" }, concurrency: { type: "string", default: "4" },
  out: { type: "string" }, "reader-model": { type: "string" }, "judge-model": { type: "string" },
  smoke: { type: "boolean", default: process.env.npm_lifecycle_event === "eval:memoryagentbench:smoke" },
  mock: { type: "boolean" }, offline: { type: "boolean" },
} });
function integer(key: "k" | "limit" | "stratify" | "concurrency", max = Infinity): number | undefined {
  const raw = values[key];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) throw new Error("Invalid --" + key + ": " + raw);
  return value;
}

const k = integer("k", 100)!;
const concurrency = integer("concurrency", 32)!;
const limit = integer("limit");
const stratify = integer("stratify");
if (values.smoke && (limit || stratify)) throw new Error("--smoke always runs the full synthetic fixture");
const mock = Boolean(values.smoke || values.mock);
if (mock && !["agentmemory", "bm25", "grep"].includes(values.adapter)) {
  throw new Error("The keyless run requires --adapter agentmemory, bm25 or grep");
}
const adapter = adapters[values.adapter];
if (!adapter) throw new Error("Unknown adapter: " + values.adapter);
const remoteClient = mock ? null : chatClientFromEnv();
if (values.adapter === "agentmemory") prepareLive();
const { python, metadata } = runtimePython();
const { items, dataset, env } = await loadMab(python, { fixture: !!values.smoke, offline: !!values.offline, stratify, limit });
const worker = evaluatorWorker(python, env);
const benchmark = memoryAgentBench(worker, values["judge-model"]);
const local = mock ? await startMockServer(mabMockReply) : null;
try {
  const client = local ? createChatClient({ baseUrl: local.baseUrl, apiKey: "mock" }) : remoteClient!;
  const outDir = resolve(values.out ?? "eval/reports/memoryagentbench-" + new Date().toISOString().replace(/[:.]/g, "-"));
  console.log("MemoryAgentBench report: " + outDir);
  const receipts = await runQa({
    benchmark, items, adapter, adapterKey: values.adapter, k, outDir, dataset, client, command: commandText(argv),
    readerModel: values["reader-model"] ?? benchmark.defaultReaderModel,
    judgeModel: values["judge-model"] ?? benchmark.defaultJudgeModel,
    selection: { limit, stratify, full: !values.smoke && !limit && !stratify }, mock, concurrency,
    config: { upstream: UPSTREAM, evaluatorRuntime: metadata,
      chunker: values.smoke ? "one prepared chunk per synthetic corpus" : "NLTK English Punkt + tiktoken gpt-4o-mini, 4096 tokens",
      judgeModels: { longmemeval: values["judge-model"] ?? LONGMEM_JUDGE, infbench: values["judge-model"] ?? SUMMARY_JUDGE } },
  });
  if (receipts.some((r) => r.status === "error")) process.exitCode = 1;
} finally {
  await Promise.all([worker.close(), local?.close()]);
}
