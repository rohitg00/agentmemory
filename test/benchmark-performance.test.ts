import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runBenchmarkChecks, runPerformance, type PerformanceSample } from "../scripts/benchmark-performance.js";

const worker = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFileSync: worker }));

const metrics = { timedQueries: 200, p50Ms: 1, p95Ms: 2, cpuMsPerQuery: 1, retainedMiB: 20, writeCpuMsPer1k: 10 };
const sample: PerformanceSample = { keyword: metrics, vector: metrics };

function compare(candidate: unknown, baseline: unknown = sample) {
  worker.mockReset().mockImplementation((_: string, args: string[]) =>
    JSON.stringify(args.at(-1) === resolve("candidate") ? candidate : baseline));
  return runPerformance("base", "candidate");
}

describe("retrieval performance gate", () => {
  it("keeps retrieval evidence and fails the job when either worker fails", async () => {
    for (const side of [resolve("base"), process.cwd()]) {
      worker.mockReset().mockImplementation((_: string, args: string[]) => {
        if (args.at(-1) !== side) return JSON.stringify(sample);
        if (side === resolve("base")) throw new Error("Worker timed out");
        return JSON.stringify({ keyword: metrics });
      });
      const retrieval = vi.fn(async () => {});
      await expect(runBenchmarkChecks("base", retrieval)).rejects.toThrow("Search performance measurement failed");
      expect(retrieval).toHaveBeenCalledExactlyOnceWith(undefined);
    }
  });

  it("reports both errors and never retries a failing retrieval check", async () => {
    const timeout = new Error("Worker timed out");
    const scope = new Error("Scope check failed");
    worker.mockReset().mockImplementationOnce(() => { throw timeout; }).mockReturnValue(JSON.stringify(sample));
    const retrieval = vi.fn(async () => { throw scope; });
    await expect(runBenchmarkChecks("base", retrieval)).rejects.toMatchObject({
      errors: [expect.objectContaining({ cause: timeout }), scope],
    });
    await expect(runBenchmarkChecks("base", retrieval)).rejects.toBe(scope);
    expect(retrieval).toHaveBeenCalledTimes(2);
    expect(retrieval).toHaveBeenLastCalledWith(expect.objectContaining({ regressions: [] }));
  });

  it("launches isolated runs in alternating order and keeps the raw measurements", () => {
    const report = compare(sample);
    expect(report.rounds).toBe(6);
    expect(report.samples.baseline).toEqual(Array(report.rounds).fill(sample));
    expect(report.samples.candidate).toEqual(report.samples.baseline);
    const base = resolve("base");
    const head = resolve("candidate");
    expect(worker.mock.calls.map(([, args]) => args.at(-1))).toEqual(
      Array(3).fill([base, head, head, base]).flat(),
    );
    expect(worker).toHaveBeenCalledWith(process.execPath, [
      "--expose-gc", "--import", "tsx", expect.stringMatching(/benchmark-performance-worker\.ts$/), base,
    ], expect.objectContaining({ timeout: expect.any(Number) }));
    expect(report.rows).toHaveLength(10);
    expect(report.regressions).toEqual([]);
  });

  it("reports each higher-is-worse metric for both workloads independently", () => {
    const slower = { p50Ms: 1.3, p95Ms: 2.8, cpuMsPerQuery: 1.3, retainedMiB: 22, writeCpuMsPer1k: 14 };
    for (const workload of ["keyword", "vector"] as const) {
      const report = compare({ ...sample, [workload]: { ...metrics, ...slower } });
      expect(report.regressions).toHaveLength(5);
      expect(report.rows.filter(row => row.failed).map(row => [row.workload, row.metric]).sort()).toEqual(
        Object.keys(slower).map(metric => [workload, metric]).sort(),
      );
    }
  });

  it("requires both a relative and an absolute increase and ignores isolated spikes", () => {
    const base = { ...sample, keyword: { ...metrics, p50Ms: 0.1 } };
    const head = { ...sample, keyword: { ...metrics, p50Ms: 0.2, retainedMiB: 21 } };
    expect(compare(head, base).regressions).toEqual([]);
    worker.mockReturnValueOnce(JSON.stringify(base))
      .mockReturnValueOnce(JSON.stringify({ ...head, keyword: { ...metrics, retainedMiB: 1000 } }));
    const report = runPerformance("base", "candidate");
    expect(report.regressions).toEqual([]);
    expect(report.rows.find(row => row.workload === "keyword" && row.metric === "retainedMiB")).toMatchObject({
      baseline: 20, candidate: 21, limit: 21.6, failed: false,
    });
  });

  it("fails closed on missing, nonpositive, nonfinite and inconsistent results on either side", () => {
    for (const invalid of [null, { vector: metrics }, { ...sample, vector: {} },
      ...[199, 200.5, undefined].map(timedQueries => ({ ...sample, vector: { ...metrics, timedQueries } })),
      ...[0, -1, Infinity, NaN, "1", undefined, 3].map(p50Ms => ({ ...sample, keyword: { ...metrics, p50Ms } })),
    ]) {
      expect(() => compare(invalid)).toThrow();
      expect(() => compare(sample, invalid)).toThrow();
    }
    worker.mockReturnValueOnce("partial output");
    expect(() => runPerformance("base", "candidate")).toThrow(SyntaxError);
    worker.mockImplementationOnce(() => { throw new Error("Worker timed out"); });
    expect(() => runPerformance("base", "candidate")).toThrow("Worker timed out");
  });
});
