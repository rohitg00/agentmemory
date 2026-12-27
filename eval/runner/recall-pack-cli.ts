import { createInterface } from "node:readline";
import { z } from "zod";
import { packRecall } from "./recall-pack.js";

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--lexical")) {
  console.error("Usage: npm run --silent recall:pack [-- --lexical]");
  process.exit(1);
}
const lexical = args[0] === "--lexical";
let line = 0;
try {
  for await (const raw of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    line++;
    console.log(JSON.stringify(await packRecall(JSON.parse(raw), lexical ? "lexical" : "neural")));
  }
} catch (error) {
  // A parser or model error can include private recall text.
  const hint = error instanceof SyntaxError || error instanceof z.ZodError
    ? "Supply a query, a positive budget and an untruncated narrative recall response."
    : lexical
      ? "Verify the tokenizer with npm run eval:models -- --tokenizer-only."
      : "Verify the local models with npm run eval:models -- --pairs --budget.";
  console.error("Cannot pack recall on line " + line + ". " + hint);
  process.exitCode = 1;
}
