import { runQaCommand } from "./qa/command.js";

const receipts = await runQaCommand("locomo");
if (receipts.some((r) => r.status === "error")) process.exitCode = 1;
