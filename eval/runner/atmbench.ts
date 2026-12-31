import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { bm25Adapter } from "./adapters/bm25.js";
import { evidenceLocalAdapter, evidenceMode, evidenceReceipt } from "./adapters/evidence-local.js";
import { evidenceModel, pairModel, prepareEvidenceModel, scorePairs } from "./adapters/evidence-model.js";
import { localHybridAdapter, localHybridProvenance } from "./adapters/local-hybrid.js";
import { WorkspaceAdapter, workspaceMode, workspaceReceipt } from "./adapters/workspace.js";
import { fingerprint } from "./fingerprint.js";
import { atmFixture, prepareAtmBench } from "./qa/atmbench/data.js";
import { atmCalendarAdapter, atmPairPolicy, createAtmHybrid } from "./qa/atmbench/ranking.js";
import { atmScorer, retrieveAtmBench, scoreAtmRetrieval, TOP_K } from "./qa/atmbench/retrieval.js";
import { commandText } from "./qa/command.js";
import { chatClientFromEnv, readerClientFromEnv, redact } from "./qa/llm.js";

async function main() {
  const argv = process.argv.slice(2);
  const { values } = parseArgs({ args: argv, options: {
    adapter: { type: "string" },
    split: { type: "string" },
    offline: { type: "boolean" },
    "local-hybrid": { type: "boolean" },
    "prepare-only": { type: "boolean" },
    answers: { type: "boolean" },
    concise: { type: "boolean" },
    score: { type: "string" },
    concurrency: { type: "string" },
    smoke: { type: "boolean", default: process.env.npm_lifecycle_event === "eval:atmbench:smoke" },
    out: { type: "string" },
  } });
  const split = values.split ?? "full";
  if (split !== "full" && split !== "hard") throw new Error("--split must be full or hard");
  if (values.smoke && values.split !== undefined) throw new Error("--smoke uses its own fixture; omit --split");
  if (values.smoke && values["local-hybrid"]) throw new Error("--smoke uses keyless BM25; omit --local-hybrid");
  if (values.adapter !== undefined && values["local-hybrid"]) throw new Error("Choose --adapter or --local-hybrid");
  const qa = [values["prepare-only"], values.answers, values.score !== undefined].filter(Boolean).length;
  if (qa > 1) throw new Error("Choose one of --prepare-only, --answers or --score FILE");
  if (values.concise && !qa) throw new Error("--concise requires --prepare-only, --answers or --score FILE");
  if (qa && values.smoke) throw new Error("The ATM-Bench smoke fixture is retrieval-only");
  if (values.answers && values.offline) throw new Error("--answers calls live models. Use --prepare-only or --score FILE offline");
  if (!values.answers && values.concurrency !== undefined) throw new Error("--concurrency applies to --answers only");
  if (values.score !== undefined && (!values.score || values.adapter || values["local-hybrid"])) {
    throw new Error("--score requires a receipts file and reuses its original retrieval");
  }
  const rerank = values.adapter === "atm-hybrid-rerank";
  const hybrid = rerank || values.adapter === "atm-hybrid";
  const evidence = hybrid ? createAtmHybrid(undefined, rerank ? scorePairs : undefined)
    : values.adapter === "atm-calendar" ? atmCalendarAdapter : evidenceMode(values.adapter);
  if (hybrid && !values.offline) await prepareEvidenceModel(true);
  if (rerank && !values.offline) await prepareEvidenceModel(true, pairModel);
  const mode = evidence ? undefined : workspaceMode(values.adapter, "bm25");
  const adapter = evidence ?? (mode ? new WorkspaceAdapter(mode)
    : values["local-hybrid"] ? localHybridAdapter(!!values.offline) : bm25Adapter);
  const out = resolve(values.out ?? "eval/reports/atmbench-" + new Date().toISOString().replace(/[:.]/g, "-"));
  const write = (name: string, value: unknown) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + "\n");
  const retrieval = { adapter: adapter.name, ...workspaceReceipt(adapter),
    ...(values["local-hybrid"] ? localHybridProvenance : {}), ...evidenceReceipt(adapter),
    ...(hybrid && {
      embedding: evidenceModel,
      ...(rerank && { reranker: atmPairPolicy }),
      passages: "One stored vector per record. Email summaries or a 60/40 blend of short and full visual fields, excluding IDs. Timed media add a quarter weight of normalized neighbor context within four hours.",
      fusion: "45% calendar and 55% cosine reciprocal ranks over the top 100 per index, with requested period and nearby-event support.",
    }),
    ...((hybrid || evidence === atmCalendarAdapter) && {
      lexical: "Evidence index without ID headers. Rerank up to 300 records by requested medium, explicit date and proximity to the three strongest matches.",
    }) };
  if (qa) {
    const { answerProtocol, runAtmAnswers } = await import("./qa/atmbench/answers.js");
    const { prepareScorer } = await import("./qa/atmbench/scorer.js");
    const reader = values.answers && readerClientFromEnv();
    if (values.answers && !reader) throw new Error("--answers needs READER_BASE_URL and READER_API_KEY for the reader");
    const action = reader ? { kind: "live" as const, clients: { reader, judge: chatClientFromEnv() } }
      : values.score ? { kind: "replay" as const, path: values.score } : { kind: "prepare" as const };
    const [loaded, scorer] = await Promise.all([prepareAtmBench(split, !!values.offline), prepareScorer(!!values.offline)]);
    await scorer.evaluate([]);
    const source = fingerprint(!!mode);
    const concurrency = Number(values.concurrency ?? 4);
    mkdirSync(dirname(out), { recursive: true });
    mkdirSync(out);
    const manifest = {
      benchmark: "ATM-Bench", command: commandText(argv), source, split, dataset: loaded.dataset, scorer: scorer.sources,
      protocol: values.concise ? { ...answerProtocol, readerPrompt: "atm-concise-v1" } : answerProtocol,
      scope: action.kind, corpusSize: loaded.sessions.length, planned: loaded.questions.length,
      ...(action.kind === "replay" ? {} : retrieval),
      ...(action.kind === "live" ? { concurrency, readerEndpoint: action.clients.reader.endpoint, judgeEndpoint: action.clients.judge.endpoint } : {}),
    };
    write("manifest.json", manifest);
    const result = await runAtmAnswers({ ...loaded, adapter, concise: values.concise, out, evaluate: scorer.evaluate, concurrency, mode: action });
    write("manifest.json", {
      ...manifest, readerRequestsSha256: result.readerRequestsSha256,
      context: {
        file: action.kind === "prepare" ? "prompts.ndjson" : "receipts.ndjson",
        sourcesSha256: result.sourcesSha256, records: result.records,
        recallAt30: result.recallAt30, packedSourceRecall: result.packedSourceRecall, fullRecordRecall: result.fullRecordRecall,
      },
    });
    const comparableBlockers = [
      "custom reader with ranked record excerpts and a " + answerProtocol.promptTokenLimit + " token cap",
      action.kind !== "live" && "no live answer and judge run",
      !result.standardModels && "standard reader and judge not verified",
      split !== "full" && "subset of questions",
      (!source.revision || source.dirty) && "no clean source revision",
      !(values["local-hybrid"] || hybrid || evidence === evidenceLocalAdapter || mode?.includes("hybrid")) && "non-hybrid retrieval",
    ].filter(Boolean);
    write("summary.json", { ...result, scope: action.kind, comparable: !comparableBlockers.length, comparableBlockers });
    console.log("ATM-Bench " + action.kind + ": " + loaded.questions.length + " questions. Report: " + out);
    return;
  }
  const loaded = values.smoke ? { ...atmFixture(), dataset: null } : await prepareAtmBench(split, !!values.offline);
  const details = await retrieveAtmBench(loaded.sessions, loaded.questions, adapter);
  const metrics = scoreAtmRetrieval(details);
  const recall = metrics.overall.official.metrics["recall@10"];
  const hitRate = metrics.overall["any-evidence-hit@10"];
  const dense = mode?.includes("hybrid") || hybrid || evidence === evidenceLocalAdapter;
  if (values.smoke && dense &&
      (details[0]?.retrieval_ids[0] !== "photo" || !details[1]?.retrieval_ids.includes("email1"))) {
    throw new Error("ATM-Bench hybrid fixture failed to recover known evidence");
  }
  if (values.smoke && !dense && (recall !== 0.5 || hitRate !== 2 / 3)) {
    throw new Error(`ATM-Bench smoke fixture failed: recall@10=${recall}, any-evidence-hit@10=${hitRate}`);
  }
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  write("retrieval_recall_details.json", details);
  write("summary.json", {
    command: commandText(argv),
    fingerprint: fingerprint(!!mode),
    split: values.smoke ? "fixture" : split,
    scope: "retrieval-only",
    smoke: !!values.smoke,
    dataset: loaded.dataset,
    scorer: { repository: "https://github.com/JingbiaoMei/ATM-Bench", ...atmScorer },
    ...retrieval,
    corpusSize: loaded.sessions.length,
    questionCount: details.length,
    k: TOP_K,
    ...metrics,
  });
  console.log(`ATM-Bench ${values.smoke ? "smoke fixture" : split}: ${details.length} questions, ${loaded.sessions.length} memory items`);
  console.log(`Official recall@10: ${recall.toFixed(6)}; any-evidence hit@10: ${hitRate.toFixed(6)}`);
  console.log("ATM-Bench report: " + out);
}

main().catch((error) => { console.error(redact(error instanceof Error ? error.message : String(error))); process.exitCode = 1; });
