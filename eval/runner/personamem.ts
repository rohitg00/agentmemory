import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { installIiiArchive } from "../../src/cli/engine-install.js";
import { III_PINNED_VERSION } from "../../src/version.js";
import { agentmemoryAdapter } from "./adapters/agentmemory.js";
import { evidenceMode } from "./adapters/evidence-local.js";
import { WorkspaceAdapter, workspaceMode } from "./adapters/workspace.js";
import { enginePath, repositoryRoot } from "./fingerprint.js";
import { commandText } from "./qa/command.js";
import { chatClientFromEnv, createChatClient, readerClientFromEnv } from "./qa/llm.js";
import { startMockServer } from "./qa/mock-server.js";
import { fixtureReply, personamem } from "./qa/personamem/benchmark.js";
import { CHUNK_MESSAGES, isSplit, preparePersonaMem } from "./qa/personamem/data.js";
import { runQa } from "./qa/pipeline.js";

function prepareRuntime(): void {
  execFileSync("npm", ["run", "build"], { cwd: repositoryRoot, stdio: "inherit" });
  const binPath = enginePath();
  if (existsSync(binPath)) return;
  if (process.env.AGENTMEMORY_EVAL_III) throw new Error("AGENTMEMORY_EVAL_III does not exist: " + binPath);
  const arch = { x64: "x86_64", arm64: "aarch64", arm: "armv7" }[process.arch as string];
  const target = process.platform === "linux" ? "unknown-linux-" + (process.arch === "arm" ? "gnueabihf" : "gnu")
    : process.platform === "darwin" ? "apple-darwin" : null;
  if (!arch || !target) throw new Error("PersonaMem requires a supported Linux or macOS iii-engine binary");
  const asset = "iii-" + arch + "-" + target + ".tar.gz";
  const releaseUrl = "https://github.com/iii-hq/iii/releases/download/iii/v" + III_PINNED_VERSION + "/" + asset;
  const outcome = installIiiArchive({ sh: "sh", releaseUrl, version: III_PINNED_VERSION, asset, binDir: dirname(binPath), binPath });
  if (!outcome.ok) throw new Error("Could not install the pinned iii-engine: " + outcome.detail);
}

const argv = process.argv.slice(2);
const { values } = parseArgs({ args: argv, options: {
  adapter: { type: "string", default: "agentmemory" },
  split: { type: "string" }, k: { type: "string", default: "10" },
  limit: { type: "string" }, concurrency: { type: "string", default: "4" },
  out: { type: "string" }, "reader-model": { type: "string" }, offline: { type: "boolean" },
  smoke: { type: "boolean", default: process.env.npm_lifecycle_event === "eval:personamem:smoke" },
} });
function integer(key: "k" | "limit" | "concurrency", max = Number.MAX_SAFE_INTEGER): number | undefined {
  const raw = values[key];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) throw new Error("Invalid --" + key + ": " + raw);
  return value;
}

const evidence = evidenceMode(values.adapter);
const mode = evidence ? undefined : workspaceMode(values.adapter);
const adapter = evidence ?? (mode ? new WorkspaceAdapter(mode) : agentmemoryAdapter);
const k = integer("k", 100)!;
const concurrency = integer("concurrency", 32)!;
const limit = integer("limit");
const split = values.split ?? "32k";
if (!isSplit(split)) throw new Error("--split must be 32k, 128k or 1M");
const smoke = values.smoke;
if (smoke && (values.split || limit || values["reader-model"])) {
  throw new Error("--smoke uses its own dataset and reader model; omit --split, --limit and --reader-model");
}
const readerClient = smoke ? null : readerClientFromEnv();
const remoteClient = smoke ? null : readerClient ?? chatClientFromEnv();
if (!evidence) prepareRuntime();
const { items, dataset } = await preparePersonaMem(smoke ? "fixture" : split, !!values.offline, limit);
const outDir = resolve(values.out ?? "eval/reports/personamem-" + new Date().toISOString().replace(/[:.]/g, "-"));
const mock = smoke ? await startMockServer(fixtureReply) : null;
try {
  console.log("PersonaMem report: " + outDir);
  const receipts = await runQa({
    benchmark: personamem, items, dataset, k, outDir, adapter, adapterKey: values.adapter,
    readerModel: smoke ? "personamem-fixture-v1" : values["reader-model"] ?? personamem.defaultReaderModel,
    client: mock ? createChatClient({ baseUrl: mock.baseUrl, apiKey: "mock" }) : remoteClient!,
    ...(readerClient ? { readerClient } : {}),
    command: commandText(argv), selection: { limit, full: !smoke && !limit }, mock: smoke, concurrency,
    config: { split: smoke ? "fixture" : split, messagesPerChunk: CHUNK_MESSAGES, history: "shared_context[:end_index_in_shared_context]" },
  });
  const failed = receipts.some((r) => r.status !== "ok" || (smoke && (!r.correct || !r.retrieval.sessions.length)));
  console.log("PersonaMem " + (failed ? "failed" : "completed") + ": " + receipts.length + " questions");
  if (failed) process.exitCode = 1;
} finally {
  await mock?.close();
}
