import { runQaCommand } from "./qa/command.js";

const receipts = await runQaCommand("beam");
const prepare = process.argv.includes("--prepare-only");
const failed = receipts.some((r) => r.status !== "ok" ||
  (prepare ? !r.packing || r.reader : !r.reader || !r.rubricJudge?.nuggets.length));
console.log("BEAM " + (failed ? "failed" : prepare ? "prepared" : "completed") + ": " + receipts.length + " questions");
if (failed) process.exitCode = 1;
