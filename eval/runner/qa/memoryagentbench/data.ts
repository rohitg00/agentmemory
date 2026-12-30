import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fileDigest, repositoryRoot } from "../../fingerprint.js";
import { ensureDataset, type DatasetReceipt, type DatasetSpec } from "../datasets.js";
import type { QaItem } from "../pipeline.js";

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));
const cache = join(repositoryRoot, "eval/data/memoryagentbench");
const revision = "7ea066982b140a19337e17e60d45d4076e042faf";
export const HF_REVISION = "ai-hyz/MemoryAgentBench@" + revision;
export const UPSTREAM = "HUST-AI-HYZ/MemoryAgentBench@538026089d1a8a8eff05121d0db89b388f360eba";
const hf = (file: string, bytes: number, sha256: string): DatasetSpec => ({
  name: "MemoryAgentBench " + file, url: "https://huggingface.co/datasets/ai-hyz/MemoryAgentBench/resolve/" + revision + "/" + file,
  revision: HF_REVISION, file, bytes, sha256, defaultPath: join(cache, file.split("/").at(-1)!),
});

export const SPLITS = [
  ["Accurate_Retrieval", 20_024_386, "56c3cd80fb6731a3e53cd1a6be3148f54df60ff2d290ee50e28f8acebf9655c1"],
  ["Test_Time_Learning", 3_947_476, "5338753be48f925d03318eed66117286e3489025fabe050a547bd086cd7d79c0"],
  ["Long_Range_Understanding", 49_342_452, "5ab175461954db67770d4a4cb69e569b513ebb96aceb9ee79b57f67488bcd539"],
  ["Conflict_Resolution", 1_491_588, "24d5c3f09ce0ce15625cb9f8a98f44f0d864ca6c94d7b4ad04eb697ca3a5ff45"],
] as const;
export const SHARDS = SPLITS.map(([split, bytes, digest]) => hf("data/" + split + "-00000-of-00001.parquet", bytes, digest));
const MOVIES = hf("entity2id.json", 1_758_081, "63353aca481bc9558b502f91cb98f6fa26438796fdd7e0bc06b5a1532126e8b5");
const punktRevision = "550b6625bcef1f2abff2ff770a5a0d272c9c6b2a";
const PUNKT: DatasetSpec = {
  name: "NLTK English sentence tokenizer", revision: "nltk/nltk_data@" + punktRevision,
  url: "https://raw.githubusercontent.com/nltk/nltk_data/" + punktRevision + "/packages/tokenizers/punkt_tab.zip",
  file: "punkt_tab.zip", bytes: 4_319_076, sha256: "e57f64187974277726a3417ca6f181ec5403676c717672eef6a748a7b20e0106",
  defaultPath: join(cache, "punkt_tab.zip"),
};

type Task = NonNullable<QaItem["task"]>;
interface Group {
  split: string;
  source: string;
  index: number;
  chunks: string[];
  questions: Array<Omit<Task, "split" | "source"> & { question: string; ordinal: number }>;
}

export function itemsFromGroups(groups: Group[]): QaItem[] {
  return groups.flatMap(({ split, source, index, chunks, questions }) => {
    const groupKey = [split, source, index].join("/");
    if (!chunks.length || !questions.length) throw new Error("Empty benchmark group: " + groupKey);
    const haystack = chunks.map((content, i) => ({ id: groupKey + "/chunk-" + i, content }));
    return questions.map(({ question, ordinal, ...task }) => ({
      id: groupKey + "/" + ordinal + "/" + task.upstreamId, groupKey, type: source, question,
      answer: task.answers[0], answerability: task.questionId?.includes("_abs") ? "unanswerable" : "answerable",
      goldSessionIds: [], haystack, task: { ...task, split, source },
    }));
  });
}

export function runtimePython(): { python: string; metadata: Record<string, string> } {
  const requirements = join(here, "requirements.txt");
  const digest = fileDigest(requirements);
  const venv = join(cache, "python-" + digest.slice(0, 12));
  const python = join(venv, "bin/python");
  const marker = join(venv, ".ready");
  if (!existsSync(marker)) {
    mkdirSync(cache, { recursive: true });
    execFileSync("python3", ["-m", "venv", venv], { stdio: "inherit" });
    execFileSync(python, ["-m", "pip", "--disable-pip-version-check", "install", "-r", requirements], { stdio: "inherit" });
    writeFileSync(marker, digest);
  }
  const metadata = { python: execFileSync(python, ["--version"], { encoding: "utf8" }).trim(), requirementsSha256: digest };
  return { python, metadata };
}

function fixtureFile(file: string) {
  const path = join(here, file);
  const sha256 = fileDigest(path);
  return { path, name: "Synthetic MemoryAgentBench smoke fixture", file, url: "repo:" + file,
    revision: "agentmemory/fixture-v1", sha256, expectedSha256: sha256, bytes: readFileSync(path).byteLength,
    pinned: false, downloaded: false };
}

// NLTK rejects group-writable data. Only the extractor should change its umask.
export async function withPunktData<T>(python: string, archive: string, load: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "agentmemory-punkt-"));
  try {
    await run(python, ["-I", "-c", `
import os, sys, zipfile
os.umask(0o077)
with zipfile.ZipFile(sys.argv[1]) as archive:
    archive.extractall(sys.argv[2])
`, archive, join(dir, "tokenizers")]);
    return await load(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function loadMab(python: string, options: { fixture: boolean; offline: boolean; stratify?: number; limit?: number; split?: typeof SPLITS[number][0] }) {
  const get = (spec: DatasetSpec) => ensureDataset(spec, spec.defaultPath, { download: !options.offline, allowUnpinned: false });
  const splits = SPLITS.filter(([key]) => !options.split || options.split === key);
  const downloads = options.fixture ? [fixtureFile("fixture.json")] : await Promise.all(splits.map(split => get(SHARDS[SPLITS.indexOf(split)])));
  const movies = options.fixture ? fixtureFile("fixture-movies.json") : await get(MOVIES);
  const extras = options.fixture ? [] : [await get(PUNKT)];
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONHASHSEED: "0", PYTHONDONTWRITEBYTECODE: "1",
    MAB_MOVIES: movies.path, TIKTOKEN_CACHE_DIR: join(cache, "tiktoken") };
  delete env.OPENAI_API_KEY;
  delete env.NLTK_DATA;
  const load = async (workerEnv: NodeJS.ProcessEnv) => {
    const items: QaItem[] = [];
    for (const [index, data] of downloads.entries()) {
      if (options.limit && items.length >= options.limit) break;
      const { stdout } = await run(python, [join(here, "worker.py"), "load", data.path,
        options.fixture ? "fixture" : splits[index][0], String(options.stratify ?? 0),
        String(options.limit ? options.limit - items.length : 0)], { env: workerEnv, maxBuffer: 280 * 1024 ** 2 });
      items.push(...itemsFromGroups(JSON.parse(stdout) as Group[]));
    }
    return items;
  };
  const items = extras.length
    ? await withPunktData(python, extras[0].path, (dir) => load({ ...env, NLTK_DATA: dir }))
    : await load(env);
  const files = [...downloads, movies, ...extras].map(({ path: _, ...receipt }): DatasetReceipt => receipt);
  return { items, env, dataset: { name: "MemoryAgentBench", files, pinned: files.every((f) => f.pinned),
    revision: options.fixture ? "agentmemory/fixture-v1" : HF_REVISION } };
}

interface WorkRequest {
  action: "metrics" | "longmem" | "summary-prompts" | "summary-metrics";
  task: Task;
  output: string | string[];
  question?: string;
}

export function evaluatorWorker(python: string, env: NodeJS.ProcessEnv) {
  const child = spawn(python, [join(here, "worker.py"), "evaluate"], { env, stdio: ["pipe", "pipe", "inherit"] });
  const pending: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  let failure: Error | undefined;
  function fail(error: Error) {
    failure = error;
    for (const request of pending.splice(0)) request.reject(error);
  }
  child.once("error", fail);
  child.stdin.on("error", fail);
  const closed = new Promise<void>((resolve) => child.once("close", (code) => {
    if (pending.length || code !== 0) fail(new Error("MemoryAgentBench evaluator exited: " + code));
    resolve();
  }));
  createInterface({ input: child.stdout }).on("line", (line) => {
    const request = pending.shift();
    if (!request) return;
    try {
      const response = JSON.parse(line) as { value?: unknown; error?: string };
      if (response.error) request.reject(new Error(response.error));
      else request.resolve(response.value);
    } catch (error) {
      request.reject(error as Error);
    }
  });
  return {
    ask<T>(request: WorkRequest | { action: "movie-catalog" }): Promise<T> {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        pending.push({ resolve: (value) => resolve(value as T), reject });
        child.stdin.write(JSON.stringify(request) + "\n");
      });
    },
    close() { child.stdin.end(); return closed; },
  };
}
