import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { WorkspaceAdapter } from "../adapters/workspace.js";
import { adapters } from "../cli.js";
import { repositoryRoot } from "../fingerprint.js";
import { loadLongMemEval } from "../load.js";
import { beam } from "./beam.js";
import { BEAM_CHUNK_CHARS, BEAM_INPUT, BEAM_TIERS, loadBeam, type BeamTier } from "./beam-data.js";
import { beamBrief, type BeamBrief } from "./beam-calendar.js";
import { beamHybrid, beamHybridConfig } from "./beam-hybrid.js";
import { prepareEvidenceModel } from "../adapters/evidence-model.js";
import { prepareBeamEngine } from "./beam-engine.js";
import { locomo, longMemEval, type HistoryFormat } from "./benchmarks.js";
import { ensureDataset, LOCOMO10, LONGMEMEVAL_S } from "./datasets.js";
import { chatClientFromEnv, readerClientFromEnv, createChatClient, publicEndpoint, redact } from "./llm.js";
import { ANTHROPIC_API, createAnthropicBatchClient } from "./anthropic-batch.js";
import { prepareReaderVectors, semanticAdapter } from "./compact-vectors.js";
import { contextAdapter } from "./session-context.js";
import { loadLocomo } from "./locomo.js";
import { startMockServer, type MockServer } from "./mock-server.js";
import { QA_DEFAULT_K, runQa, type QaItem, type QaReceipt } from "./pipeline.js";

export type QaBenchmarkName = "longmemeval-s" | "locomo" | "beam";

function perType(items: QaItem[], count: number): QaItem[] {
  const buckets = new Map<string, QaItem[]>();
  for (const item of items) buckets.set(item.type, [...(buckets.get(item.type) ?? []), item]);
  return [...buckets.keys()].sort().flatMap((type) => buckets.get(type)!.slice(0, count));
}

export function commandText(runArgs: string[], args = process.argv.slice(2)): { invocation: string; npmScript: string | null; runArgs: string[] } {
  const quote = (args: string[]) => args.map(redact).map((a) => /^[\w./:=@,-]+$/.test(a) ? a : "'" + a.replace(/'/g, "'\\''") + "'").join(" ");
  const npmScript = process.env.npm_lifecycle_event ?? null;
  const entry = process.argv[1] ? relative(repositoryRoot, process.argv[1]) : "";
  const prefix = npmScript ? "npm run " + npmScript + (args.length ? " --" : "") : "node --import tsx " + entry;
  return { invocation: [prefix, quote(args)].filter(Boolean).join(" "), npmScript, runArgs: runArgs.map(redact) };
}

export async function runQaCommand(name: QaBenchmarkName, argv: string[] = process.argv.slice(2)): Promise<QaReceipt[]> {
  const { values } = parseArgs({ args: argv, options: {
    data: { type: "string" }, adapter: { type: "string", default: "agentmemory" }, k: { type: "string", default: String(QA_DEFAULT_K) },
    limit: { type: "string" }, stratify: { type: "string" }, out: { type: "string" },
    "reader-model": { type: "string" }, "judge-model": { type: "string" }, cot: { type: "boolean", default: false },
    "include-adversarial": { type: "boolean", default: false }, concurrency: { type: "string" },
    categories: { type: "string" },
    "context-tokens": { type: "string" }, "prepare-only": { type: "boolean", default: false },
    "save-prompts": { type: "boolean" },
    "beam-reader": { type: "string" }, "locomo-reader": { type: "string" }, "longmemeval-reader": { type: "string" },
    offline: { type: "boolean", default: false }, "allow-unpinned": { type: "boolean", default: false },
    mock: { type: "boolean", default: false },
    tier: { type: "string" }, smoke: { type: "boolean", default: false },
    "history-format": { type: "string" }, "note-model": { type: "string" }, batch: { type: "boolean", default: false }, con: { type: "boolean", default: false }, types: { type: "string" },
  } });
  const integer = (key: "k" | "limit" | "stratify" | "concurrency" | "context-tokens"): number | undefined => {
    const raw = values[key];
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) throw new Error("--" + key + " must be a positive integer");
    return value;
  };
  const hybrid = values.adapter === "beam-hybrid";
  if (hybrid && name !== "beam") throw new Error("--adapter beam-hybrid applies to BEAM only");
  const datedBeam = values["beam-reader"] === "dated";
  if (values["beam-reader"] !== undefined && (!hybrid || !datedBeam)) {
    throw new Error("--beam-reader dated requires --adapter beam-hybrid");
  }
  let adapter = hybrid ? beamHybrid() : adapters[values.adapter];
  if (!adapter) throw new Error("Unknown adapter: " + values.adapter + " (choose " + Object.keys(adapters).join(", ") + ")");
  if (name !== "locomo" && values["include-adversarial"]) throw new Error("--include-adversarial applies to LoCoMo only");
  let categories: number[] | undefined;
  if (values.categories !== undefined) {
    if (name !== "locomo") throw new Error("--categories applies to LoCoMo only");
    const ids = values.categories.split(",").map((id) => id.trim());
    if (ids.some((id) => !/^[1-5]$/.test(id))) throw new Error("--categories must be a comma-separated list of LoCoMo category IDs (1-5)");
    categories = [...new Set(ids.map(Number))];
    if (categories.includes(5) && !values["include-adversarial"]) throw new Error("LoCoMo category 5 requires --include-adversarial");
  }
  const locomoReader = values["locomo-reader"];
  const dated = locomoReader === "compact-bge-dated";
  const compactLocomoReader = dated || locomoReader === "compact" || locomoReader === "compact-bge";
  if (locomoReader !== undefined) {
    if (name !== "locomo") throw new Error("--locomo-reader applies to LoCoMo only");
    if (locomoReader !== "v1" && locomoReader !== "v2" && !compactLocomoReader) {
      throw new Error("--locomo-reader must be v1 or v2, or compact, compact-bge or compact-bge-dated with --context-tokens");
    }
  }
  if (name !== "longmemeval-s" && (values.cot || values.con || values["history-format"] !== undefined)) {
    throw new Error("--cot, --con and --history-format apply to LongMemEval only");
  }
  if (values["note-model"] !== undefined && !values.con) throw new Error("--note-model needs --con");
  if (values["note-model"] !== undefined && !values["note-model"].trim()) throw new Error("--note-model needs a model name");
  if (values.batch && (values.mock || publicEndpoint(process.env.READER_BASE_URL ?? "https://invalid") !== ANTHROPIC_API)) {
    throw new Error("--batch needs READER_BASE_URL=" + ANTHROPIC_API + " and READER_API_KEY, and no --mock");
  }
  const historyFormat = (values["history-format"] ?? "nl") as HistoryFormat;
  if (name !== "beam" && (values.tier || values.smoke)) throw new Error("--tier and --smoke apply to BEAM only");
  const tier = (values.tier ?? "100K").toUpperCase() as BeamTier;
  if (name === "beam" && !Object.hasOwn(BEAM_TIERS, tier)) throw new Error("Choose a BEAM tier: 100K, 500K, 1M, 10M");
  if (name === "beam" && values["allow-unpinned"]) throw new Error("BEAM requires the pinned dataset files");
  if (values.smoke && (tier !== "100K" || values.data || values.adapter === "vector")) {
    throw new Error("BEAM --smoke requires the built-in 100K-format fixture and a keyless adapter");
  }
  const k = integer("k")!;
  if (k > 100) throw new Error("k must be between 1 and 100");
  const budget = integer("context-tokens");
  if (hybrid && !budget) throw new Error("--adapter beam-hybrid needs --context-tokens");
  const prepareOnly = values["prepare-only"];
  if (values["save-prompts"] && !prepareOnly) throw new Error("--save-prompts requires --prepare-only");
  const longReader = values["longmemeval-reader"];
  const contextual = longReader === "compact-bge-context";
  if (longReader !== undefined) {
    if (name !== "longmemeval-s" || !budget || !["compact", "compact-bge", "compact-bge-context", "timeline"].includes(longReader)) {
      throw new Error("--longmemeval-reader requires LongMemEval, --context-tokens and compact, compact-bge, compact-bge-context or timeline");
    }
    if (longReader !== "compact" && values.adapter !== "bm25") throw new Error(longReader + " needs --adapter bm25");
  }
  if (name === "locomo" && Boolean(budget) !== compactLocomoReader) {
    throw new Error("Outside LongMemEval and BEAM, use --context-tokens together with --locomo-reader compact, compact-bge or compact-bge-dated");
  }
  if (budget && (values.cot || values.con || values["history-format"] !== undefined)) {
    throw new Error("--context-tokens conflicts with --cot, --con and --history-format");
  }
  if (prepareOnly && (!budget || values.batch || values.mock || (!hybrid && values.adapter !== "bm25"))) {
    throw new Error("--prepare-only requires --context-tokens and --adapter bm25 or beam-hybrid without --mock or --batch");
  }
  // Compact QA can overlap requests across independent histories. Make that opt-in for live calls.
  const concurrency = integer("concurrency") ?? (budget && !values.batch && !prepareOnly ? 1 : 4);
  const markedTurns = budget ? new Map<string, Set<string>>() : undefined;
  const profiles = hybrid ? new Map<string, BeamBrief>() : undefined;
  let benchmark = await (async () => {
    if (name === "beam") {
      const mode = datedBeam ? "beam-hybrid-dated-v1" : hybrid ? "beam-hybrid-v1" : undefined;
      return budget ? (await import("./beam-compact.js")).compactBeam(budget, mode, profiles) : beam;
    }
    if (name === "locomo") {
      return locomo(compactLocomoReader ? "v2" : locomoReader);
    }
    return longMemEval({ cot: values.cot, historyFormat, con: values.con });
  })();
  if (values.batch) {
    if (name !== "longmemeval-s" && name !== "locomo") throw new Error("--batch applies to LongMemEval and LoCoMo only");
    const models = [values["reader-model"] ?? benchmark.defaultReaderModel, ...(values["note-model"] ? [values["note-model"]] : [])];
    const other = models.find((m) => !/^claude-/i.test(m));
    if (other) throw new Error("--batch sends Claude models only; pass --reader-model claude-... instead of " + other);
  }
  const useMock = values.mock || (values.smoke && !prepareOnly);
  let mock: MockServer | null = null;
  const client = prepareOnly ? { endpoint: "disabled", async complete(): Promise<never> { throw new Error("Model calls disabled"); } } :
    useMock ? createChatClient({ apiKey: "mock", baseUrl: (mock = await startMockServer()).baseUrl }) : chatClientFromEnv();
  const readerClient = useMock || prepareOnly ? null : values.batch ? (readerClientFromEnv(), createAnthropicBatchClient({ apiKey: process.env.READER_API_KEY! }))
    : readerClientFromEnv();
  try {
    const loaded = name === "beam" ? await loadBeam(tier, { data: values.data, download: !values.offline, smoke: values.smoke, dated: datedBeam }) : await (async () => {
      const spec = name === "locomo" ? LOCOMO10 : LONGMEMEVAL_S;
      const dataPath = values.data ?? (name === "locomo" ? process.env.LOCOMO_PATH : process.env.LONGMEMEVAL_PATH) ?? spec.defaultPath;
      const { path, ...dataset } = await ensureDataset(spec, dataPath, { download: !values.offline, allowUnpinned: values["allow-unpinned"] });
      const items: QaItem[] = name === "locomo"
        ? loadLocomo(path, { includeAdversarial: values["include-adversarial"] }, markedTurns)
        : loadLongMemEval(path, undefined, markedTurns).map((q) => {
          if (q.answer === undefined) throw new Error("LongMemEval question " + q.id + " has no answer");
          return { ...q, answer: q.answer, answerability: q.answerability ?? "answerable", groupKey: q.id };
        });
      return { dataset, items, loadHaystack: undefined };
    })();
    let items = loaded.items;
    const types = values.types?.split(",").map((t) => t.trim()).filter(Boolean);
    if (values.types !== undefined) {
      const known = new Set(items.map((q) => q.type));
      if (!types?.length || types.some((t) => !known.has(t))) {
        throw new Error("--types takes a comma-separated list of question types from: " + [...known].sort().join(", "));
      }
      items = items.filter((q) => types.includes(q.type));
    }
    const stratify = integer("stratify");
    const limit = integer("limit");
    if (categories) items = items.filter((item) => item.category !== undefined && categories.includes(item.category));
    if (stratify) items = perType(items, stratify);
    if (limit) items = items.slice(0, limit);
    const allDefaultCategories = !categories || [1, 2, 3, 4].every((id) => categories.includes(id));
    const label = name === "beam" ? "beam-" + (values.smoke ? "smoke" : tier.toLowerCase()) : name + "-qa";
    const out = values.out ?? "eval/reports/" + label + "-" + new Date().toISOString().replace(/[:.]/g, "-");
    if (name === "beam" && (values.adapter === "agentmemory" || adapter instanceof WorkspaceAdapter)) prepareBeamEngine(values.offline);
    if (name === "beam") console.log("BEAM receipts: " + resolve(out));
    if (hybrid) await prepareEvidenceModel(!values.offline);
    const semantic = contextual || dated || locomoReader === "compact-bge" || longReader === "compact-bge";
    const local = semantic && name !== "beam" ? await prepareReaderVectors(items, !values.offline, name) : undefined;
    if (compactLocomoReader) {
      benchmark = (await import("./locomo-compact.js")).compactLocomo(budget!, local?.vectors, dated);
    } else if (name === "longmemeval-s" && budget) {
      const { compactLongMemEval, timelineAdapter } = await import("./compact-reader.js");
      if (local) adapter = contextual ? contextAdapter(local.vectors) : semanticAdapter(local.vectors);
      else if (longReader === "timeline") adapter = timelineAdapter;
      const mode = local ? (contextual ? { contextual: local.vectors } : local.vectors)
        : longReader === "timeline" ? "timeline" : "compact";
      benchmark = compactLongMemEval(budget, mode);
    }
    const load = loaded.loadHaystack;
    const loadHaystack = profiles && load ? async (key: string) => {
      const sessions = await load(key);
      profiles.set(key, beamBrief(sessions, budget!, datedBeam));
      return sessions;
    } : load;
    return await runQa({
      benchmark, items, adapter, adapterKey: values.adapter, k, outDir: resolve(out),
      loadHaystack, dataset: loaded.dataset, readerModel: values["reader-model"] ?? benchmark.defaultReaderModel,
      ...(values["note-model"] ? { noteModel: values["note-model"] } : {}),
      judgeModel: values["judge-model"] ?? benchmark.defaultJudgeModel, client,
      ...(readerClient ? { readerClient } : {}), command: commandText(argv),
      selection: { limit, stratify, categories, ...(types ? { types } : {}),
        full: !limit && !stratify && !types && allDefaultCategories && !values["include-adversarial"] && !values.smoke },
      mock: useMock, concurrency, prepareOnly, markedTurns, savePrompts: values["save-prompts"],
      config: {
        ...(name === "beam" && { tier, chunkChars: BEAM_CHUNK_CHARS, beamInput: BEAM_INPUT }),
        ...(hybrid && { beamHybrid: beamHybridConfig }),
        ...(name === "locomo" && { includeAdversarial: values["include-adversarial"] }),
        ...(name === "longmemeval-s" && !budget && { cot: values.cot, historyFormat, con: values.con }),
        ...(budget && { contextTokens: budget, prepareOnly }),
        ...(local && { embeddingPreparation: local.receipt }),
      },
    });
  } finally {
    await mock?.close();
  }
}
