import { startEvaluation } from "./contract.js";

const key = process.env.AGENTMEMORY_EVAL_KEY;
if (!key) throw new Error("Set AGENTMEMORY_EVAL_KEY to a separate random key");
const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
try {
  const service = await startEvaluation(key, !process.argv.includes("--direct"), shutdown.signal);
  try {
    if (!shutdown.signal.aborted) {
      console.log("Local evaluation endpoint", service.url);
      await new Promise<void>(resolve => shutdown.signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  } finally {
    await service.close();
  }
} catch (err) {
  if (!shutdown.signal.aborted || err !== shutdown.signal.reason) throw err;
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
