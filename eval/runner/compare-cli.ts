import { parseArgs } from "node:util";
import { compareRuns } from "./compare.js";

const usage = "npm run eval:compare -- --baseline DIR --baseline-adapter NAME [--candidate DIR] --candidate-adapter NAME [--metric recall-all|hit] [--at K] [--fail-on-regression]";

try {
  const { values } = parseArgs({ options: {
    baseline: { type: "string" }, "baseline-adapter": { type: "string" },
    candidate: { type: "string" }, "candidate-adapter": { type: "string" },
    at: { type: "string" }, metric: { type: "string", default: "recall-all" }, "fail-on-regression": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log(usage);
  } else {
    const { baseline, candidate = baseline, metric } = values;
    if (!baseline || !candidate || !values["baseline-adapter"] || !values["candidate-adapter"] ||
        (metric !== "hit" && metric !== "recall-all")) throw new Error(usage);
    const result = compareRuns(baseline, values["baseline-adapter"], candidate, values["candidate-adapter"], metric,
      values.at === undefined ? undefined : Number(values.at));
    console.log(JSON.stringify(result, null, 2));
    if (values["fail-on-regression"] && result.regressions.length) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : usage);
  process.exitCode = 2;
}
