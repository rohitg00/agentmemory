import { prepareBudgetTokenizer } from "./token-budget.js";
import { prepareEvidenceModel, pairModel } from "./adapters/evidence-model.js";

const tokenizerOnly = process.argv.includes("--tokenizer-only");
if (!tokenizerOnly) {
  console.log("Verified local model at " + await prepareEvidenceModel(true));
  if (process.argv.includes("--pairs")) console.log("Verified local model at " + await prepareEvidenceModel(true, pairModel));
}
if (tokenizerOnly || process.argv.includes("--budget")) {
  console.log("Verified local tokenizer at " + await prepareBudgetTokenizer(true));
}
