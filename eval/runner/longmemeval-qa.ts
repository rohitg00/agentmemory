import { runQaCommand } from "./qa/command.js";

const receipts = await runQaCommand("longmemeval-s");
if (receipts.some((r) => r.status === "error")) process.exitCode = 1;
