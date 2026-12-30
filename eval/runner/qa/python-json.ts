import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function pythonRows(args: string[], input: unknown, count: number, python = "python3"): Promise<unknown[]> {
  const json = JSON.stringify(input);
  // Large archives exceed pipe buffers. Drain both streams while sending input and close stdin at EOF.
  const parser = run(python, ["-I", "-B", "-X", "utf8", ...args], {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60_000, env: { PATH: process.env.PATH, OPENBLAS_NUM_THREADS: "1", VECLIB_MAXIMUM_THREADS: "1" },
  });
  const [{ stdout }] = await Promise.all([parser, pipeline([json], parser.child.stdin!)]);
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows) || rows.length !== count) throw new Error("Unexpected Python result count");
  return rows;
}
