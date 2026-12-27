import { runQaCommand } from "./qa/command.js";

const receipts = await runQaCommand("beam");
const failed = receipts.some((r) => r.status !== "ok" || !r.reader || !r.rubricJudge?.nuggets.length);
console.log("BEAM " + (failed ? "failed" : "completed") + ": " + receipts.length + " questions");
if (failed) process.exitCode = 1;
