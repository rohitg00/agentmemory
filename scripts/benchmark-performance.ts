import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const fixtures = {
  timedPasses: 4,
  keyword: { records: 10_000, k: 5 },
  vector: { records: 2_048, k: 20, dimensions: 3_072, queriesPerPass: 50 },
};

const positive = z.number().positive();
const metrics = z.object({
  timedQueries: z.number().int().min(200),
  p50Ms: positive,
  p95Ms: positive,
  cpuMsPerQuery: positive,
  retainedMiB: positive,
  writeCpuMsPer1k: positive,
}).refine(m => m.p95Ms >= m.p50Ms, "p95 is below p50");
const sample = z.object({ keyword: metrics, vector: metrics });
export type PerformanceSample = z.infer<typeof sample>;
type Metric = Exclude<keyof PerformanceSample["keyword"], "timedQueries">;

const tolerances = {
  p50Ms: { relative: 0.20, absolute: 0.12 },
  p95Ms: { relative: 0.35, absolute: 0.30 },
  cpuMsPerQuery: { relative: 0.20, absolute: 0.12 },
  retainedMiB: { relative: 0.08, absolute: 0.75 },
  writeCpuMsPer1k: { relative: 0.25, absolute: 3 },
} satisfies Record<Metric, { relative: number; absolute: number }>;

export type PerformanceRow = {
  workload: keyof PerformanceSample;
  metric: Metric;
  baseline: number;
  candidate: number;
  limit: number;
  failed: boolean;
};

export type PerformanceReport = {
  node: string;
  platform: string;
  rounds: number;
  fixtures: typeof fixtures;
  rows: PerformanceRow[];
  regressions: string[];
  samples: { baseline: PerformanceSample[]; candidate: PerformanceSample[] };
};

function measure(root: string): PerformanceSample {
  const worker = fileURLToPath(new URL("./benchmark-performance-worker.ts", import.meta.url));
  const result = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", worker, resolve(root)], {
    encoding: "utf8", timeout: 30_000,
  });
  return sample.parse(JSON.parse(result));
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

export function runPerformance(baselineRoot: string, candidateRoot = process.cwd()): PerformanceReport {
  const rounds = 6;
  const samples: PerformanceReport["samples"] = { baseline: [], candidate: [] };
  const roots = { baseline: baselineRoot, candidate: candidateRoot };
  const order = ["baseline", "candidate"] as const;
  for (let i = 0; i < rounds; i++) {
    for (const side of i % 2 ? [...order].reverse() : order) {
      samples[side].push(measure(roots[side]));
    }
  }

  const rows: PerformanceRow[] = [];
  const regressions: string[] = [];
  for (const workload of ["keyword", "vector"] as const) {
    for (const metric of Object.keys(tolerances) as Metric[]) {
      const baseline = median(samples.baseline.map(s => s[workload][metric]));
      const candidate = median(samples.candidate.map(s => s[workload][metric]));
      const { relative, absolute } = tolerances[metric];
      const limit = baseline + Math.max(baseline * relative, absolute);
      const failed = candidate > limit;
      rows.push({ workload, metric, baseline, candidate, limit, failed });
      if (failed) regressions.push(workload + " " + metric + " " + candidate.toFixed(3) + " exceeds " + limit.toFixed(3));
    }
  }
  return { node: process.version, platform: process.platform + "-" + process.arch, rounds, fixtures, rows, regressions, samples };
}

// Keep timing serial, but collect retrieval evidence even when a worker fails.
export async function runBenchmarkChecks(
  baselineRoot: string,
  retrieval: (performance: PerformanceReport | undefined) => Promise<void>,
) {
  let performance: PerformanceReport;
  try {
    performance = runPerformance(baselineRoot);
  } catch (cause) {
    const failure = new Error("Search performance measurement failed", { cause });
    try {
      await retrieval(undefined);
    } catch (error) {
      throw new AggregateError([failure, error], "Search performance and retrieval checks both failed");
    }
    throw failure;
  }
  await retrieval(performance);
}
