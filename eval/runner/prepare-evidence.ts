import { prepareEvidenceModel, pairModel } from "./adapters/evidence-model.js";

console.log("Verified local model at " + await prepareEvidenceModel(true));
if (process.argv.includes("--pairs")) console.log("Verified local model at " + await prepareEvidenceModel(true, pairModel));
