import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { adapters } from "../cli.js";
import { repositoryRoot } from "../fingerprint.js";
import { loadLongMemEval } from "../load.js";
import { locomo, longMemEval } from "./benchmarks.js";
import { ensureDataset, LOCOMO10, LONGMEMEVAL_S } from "./datasets.js";
import { chatClientFromEnv, createChatClient, redact } from "./llm.js";
import { loadLocomo } from "./locomo.js";
import { startMockServer, type MockServer } from "./mock-server.js";
import { runQa, type QaItem, type QaReceipt } from "./pipeline.js";

export type QaBenchmarkName = "longmemeval-s" | "locomo";

function perType(items: QaItem[], count: number): QaItem[] {
  const buckets = new Map<string, QaItem[]>();
  for (const item of items) buckets.set(item.type, [...(buckets.get(item.type) ?? []), item]);
  return [...buckets.keys()].sort().flatMap((type) => buckets.get(type)!.slice(0, count));
}

export function commandText(runArgs: string[]): { invocation: string; npmScript: string | null; runArgs: string[] } {
  const quote = (args: string[]) => args.map(redact).map((a) => (/^[\w./:=@,-]+$/.test(a) ? a : JSON.stringify(a))).join(" ");
  const npmScript = process.env.npm_lifecycle_event ?? null;
  const args = process.argv.slice(2);
  const entry = process.argv[1] ? relative(repositoryRoot, process.argv[1]) : "";
  const prefix = npmScript ? "npm run " + npmScript + (args.length ? " --" : "") : "node --import tsx " + entry;
  return { invocation: [prefix, quote(args)].filter(Boolean).join(" "), npmScript, runArgs: runArgs.map(redact) };
}

export async function runQaCommand(name: QaBenchmarkName, argv: string[] = process.argv.slice(2)): Promise<QaReceipt[]> {
  const { values } = parseArgs({ args: argv, options: {
    data: { type: "string" }, adapter: { type: "string", default: "agentmemory" }, k: { type: "string", default: "10" },
    limit: { type: "string" }, stratify: { type: "string" }, out: { type: "string" },
    "reader-model": { type: "string" }, "judge-model": { type: "string" }, cot: { type: "boolean", default: false },
    "include-adversarial": { type: "boolean", default: false }, concurrency: { type: "string", default: "4" },
    offline: { type: "boolean", default: false }, "allow-unpinned": { type: "boolean", default: false },
    mock: { type: "boolean", default: false },
  } });
  const integer = (key: "k" | "limit" | "stratify" | "concurrency"): number | undefined => {
    const raw = values[key];
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) throw new Error("--" + key + " must be a positive integer");
    return value;
  };
  const adapter = adapters[values.adapter];
  if (!adapter) throw new Error("Unknown adapter: " + values.adapter + " (choose " + Object.keys(adapters).join(", ") + ")");
  if (name === "longmemeval-s" && values["include-adversarial"]) throw new Error("--include-adversarial applies to LoCoMo only");
  if (name === "locomo" && values.cot) throw new Error("--cot applies to LongMemEval only");
  const benchmark = name === "locomo" ? locomo() : longMemEval({ cot: values.cot });
  let mock: MockServer | null = null;
  const client = values.mock ? createChatClient({ apiKey: "mock", baseUrl: (mock = await startMockServer()).baseUrl }) : chatClientFromEnv();
  try {
    const spec = name === "locomo" ? LOCOMO10 : LONGMEMEVAL_S;
    const dataPath = values.data ?? (name === "locomo" ? process.env.LOCOMO_PATH : process.env.LONGMEMEVAL_PATH) ?? spec.defaultPath;
    const dataset = await ensureDataset(spec, dataPath, { download: !values.offline, allowUnpinned: values["allow-unpinned"] });
    const { path, ...receipt } = dataset;
    let items: QaItem[] = name === "locomo"
      ? loadLocomo(path, { includeAdversarial: values["include-adversarial"] })
      : loadLongMemEval(path).map((q) => {
        if (q.answer === undefined) throw new Error("LongMemEval question " + q.id + " has no answer");
        return { ...q, answer: q.answer, answerability: q.answerability ?? "answerable", groupKey: q.id };
      });
    const stratify = integer("stratify");
    const limit = integer("limit");
    if (stratify) items = perType(items, stratify);
    if (limit) items = items.slice(0, limit);
    const out = values.out ?? "eval/reports/" + name + "-qa-" + new Date().toISOString().replace(/[:.]/g, "-");
    return await runQa({
      benchmark, items, adapter, adapterKey: values.adapter, k: integer("k")!, outDir: resolve(out),
      dataset: receipt, readerModel: values["reader-model"] ?? benchmark.defaultReaderModel,
      judgeModel: values["judge-model"] ?? benchmark.defaultJudgeModel, client, command: commandText(argv),
      selection: { limit, stratify, full: !limit && !stratify && (name === "longmemeval-s" || values["include-adversarial"] === false) },
      mock: values.mock, concurrency: integer("concurrency")!,
      config: name === "locomo" ? { includeAdversarial: values["include-adversarial"] } : { cot: values.cot },
    });
  } finally {
    await mock?.close();
  }
}
