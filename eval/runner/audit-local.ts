import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { exclusions } from "./beam-audit.js";
import { loadLongMemEval } from "./load.js";
import { prepareAtmBench } from "./qa/atmbench/data.js";
import { prepareScorer } from "./qa/atmbench/scorer.js";
import { BEAM_TIERS, loadBeam, type BeamTier } from "./qa/beam-data.js";
import { ensureDataset, LOCOMO10, LONGMEMEVAL_S } from "./qa/datasets.js";
import { auditLocal, beamControlPrompts } from "./qa/local-audit.js";
import { loadLocomo } from "./qa/locomo.js";
import type { QaItem } from "./qa/pipeline.js";

const { values } = parseArgs({ options: {
  benchmark: { type: "string" }, tier: { type: "string" }, data: { type: "string" }, exclusions: { type: "string" },
  controls: { type: "string" }, "print-beam-controls": { type: "boolean" },
  "reader-max-tokens": { type: "string" },
  prompts: { type: "string" }, responses: { type: "string" }, "context-tokens": { type: "string" },
} });
const { benchmark, tier, data } = values;
const lines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));

async function replay() {
  assert(values.prompts && values.responses && values["context-tokens"], "Supply --prompts, --responses and --context-tokens");
  const limit = Number(values["context-tokens"]);
  const cap = values["reader-max-tokens"];
  const readerMaxTokens = cap === undefined ? undefined : Number(cap);
  const responses = lines(values.responses);
  const inputs = lines(values.prompts);
  if (benchmark === "beam") {
    assert(tier && Object.hasOwn(BEAM_TIERS, tier) && values.exclusions, "BEAM requires --tier and --exclusions");
    assert(values.controls, "BEAM requires --controls with recorded judge scale checks");
    const { items, dataset } = await loadBeam(tier as BeamTier, { data, download: false, smoke: false });
    const excluded = exclusions(values.exclusions, tier as BeamTier);
    const result = await auditLocal(items, inputs, responses, limit, { kind: "beam", excluded, controls: lines(values.controls) }, readerMaxTokens);
    return { dataset, tier, metric: "rubric coverage including event coverage", ...result };
  }
  assert(!tier && !values.exclusions && !values.controls, "--tier, --exclusions and --controls apply to BEAM only");
  if (benchmark === "atmbench") {
    assert(!data, "ATM-Bench reads its pinned local archive");
    const { questions, answers, dataset } = await prepareAtmBench("full", true);
    const items: QaItem[] = questions.map(q => ({ ...q, groupKey: q.id, answer: answers.get(q.id)!,
      answerability: "answerable", goldSessionIds: q.evidenceIds, haystack: [] }));
    const { evaluate } = await prepareScorer(true);
    const messages = inputs.map(r => ({ ...r, id: r.questionId }));
    const result = await auditLocal(items, messages, responses, limit, { kind: "atmbench", evaluate }, readerMaxTokens);
    return { dataset, metric: "ATM-Bench answer score", ...result };
  }
  assert(benchmark === "locomo" || benchmark === "longmemeval-s", "Unknown benchmark");
  const spec = benchmark === "locomo" ? LOCOMO10 : LONGMEMEVAL_S;
  const { path, ...dataset } = await ensureDataset(spec, data ?? spec.defaultPath, { download: false, allowUnpinned: false });
  const items: QaItem[] = benchmark === "locomo" ? loadLocomo(path, { includeAdversarial: false }) :
    loadLongMemEval(path).map(q => {
      assert(q.answer !== undefined);
      return { ...q, groupKey: q.id, answer: q.answer, answerability: q.answerability ?? "answerable" };
    });
  const result = await auditLocal(items, inputs, responses, limit, { kind: benchmark }, readerMaxTokens);
  return { dataset, metric: "answer accuracy", ...result };
}

if (values["print-beam-controls"]) {
  assert(Object.keys(values).length === 1, "--print-beam-controls takes no other options");
  for (const row of beamControlPrompts()) console.log(JSON.stringify(row));
} else {
  const { dataset, ...result } = await replay();
  assert(dataset.pinned);
  console.log(JSON.stringify({ benchmark, revision: dataset.revision,
    files: ("files" in dataset ? dataset.files : [dataset]).map(file => file.sha256), ...result }, null, 2));
}
