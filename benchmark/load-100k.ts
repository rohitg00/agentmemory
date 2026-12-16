import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { bearerHeaders, isLoopbackUrl } from "../src/secret-store.js";
import { pXX } from "./lib/percentiles.js";
import { buildContent, mulberry32 } from "./lib/corpus.js";

type LoadRequest = (path: string, init: RequestInit) => Promise<Response>;

interface RunConfig {
  baseUrl: string;
  request: LoadRequest;
  Ns: number[];
  Cs: number[];
  opsPerCell: number;
  seed: number;
  outDir: string;
  autoStart: boolean;
}

function parseIntList(raw: string | undefined, fallback: number[]): number[] {
  if (!raw) return fallback;
  const out = raw
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  return out.length > 0 ? out : fallback;
}

function loadConfig(): RunConfig {
  const target = process.env.AGENTMEMORY_URL;
  const secret = process.env.AGENTMEMORY_SECRET?.trim();
  const raw = target || "http://localhost:3111";
  if (!URL.canParse(raw)) throw new Error("Invalid AGENTMEMORY_URL");
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("AGENTMEMORY_URL must be an HTTP(S) URL without credentials, query or fragment");
  }
  if (secret && (!target || !isLoopbackUrl(raw) || url.pathname !== "/")) {
    throw new Error("With AGENTMEMORY_SECRET, set AGENTMEMORY_URL to a disposable loopback origin");
  }
  const baseUrl = url.href.replace(/\/+$/, "");
  // A load test writes thousands of records. Never pick up a personal daemon's stored secret.
  const auth = secret ? bearerHeaders(baseUrl, {
    AGENTMEMORY_SECRET: secret,
    AGENTMEMORY_CREDENTIAL_MODE: "explicit",
  }) : {};
  return {
    baseUrl,
    request(path, init) {
      const headers = new Headers(init.headers);
      if (auth.Authorization) headers.set("Authorization", auth.Authorization);
      return fetch(baseUrl + path, { ...init, headers, redirect: "error" });
    },
    Ns: parseIntList(process.env["BENCH_N"], [1000, 10000, 100000]),
    Cs: parseIntList(process.env["BENCH_C"], [1, 10, 100]),
    opsPerCell: parseInt(process.env["BENCH_OPS"] || "200", 10) || 200,
    seed: parseInt(process.env["BENCH_SEED"] || "12648430", 10) || 12648430,
    outDir:
      process.env["BENCH_OUT_DIR"] ||
      resolve(process.cwd(), "benchmark", "results"),
    autoStart: process.env["AGENTMEMORY_BENCH_AUTOSTART"] === "1",
  };
}

async function waitForLivez(request: LoadRequest, timeoutMs: number): Promise<void> {
  const start = Date.now();
  let lastErr: unknown = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await request("/agentmemory/livez", {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) return;
      lastErr = new Error(`livez HTTP ${res.status}`);
    } catch {
      lastErr = new Error("liveness request failed");
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const reason =
    lastErr instanceof Error ? lastErr.message : String(lastErr ?? "unknown");
  throw new Error(
    `daemon did not become ready within ${timeoutMs} ms: ${reason}`,
  );
}

function maybeStartDaemon(): ChildProcess | null {
  const candidates = ["dist/cli.mjs", "dist/cli.js"].map((p) =>
    resolve(process.cwd(), p),
  );
  const cliPath = candidates.find((p) => existsSync(p));
  if (!cliPath) {
    throw new Error(
      `AGENTMEMORY_BENCH_AUTOSTART=1 but neither ${candidates.join(" nor ")} exists — run \`npm run build\` first`,
    );
  }
  const child = spawn(process.execPath, [cliPath, "start"], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
  });
  child.stdout?.on("data", () => {
    /* drain */
  });
  child.stderr?.on("data", () => {
    /* drain */
  });
  return child;
}

function shortGitSha(): string {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (sha) return sha;
  } catch {
    /* no git */
  }
  return `nogit-${Date.now().toString(36)}`;
}

interface CellResult {
  endpoint: string;
  N: number;
  C: number;
  ops: number;
  errors: number;
  wall_ms: number;
  throughput_per_sec: number;
  p50_ms: number;
  p90_ms: number;
  p99_ms: number;
  min_ms: number;
  max_ms: number;
}

/**
 * Issue `total` requests against `fetcher`, capped at `concurrency`
 * in-flight at any moment. Records per-request latency in ms.
 */
async function driveLoad(
  concurrency: number,
  total: number,
  fetcher: (i: number) => Promise<void>,
): Promise<{ latencies: number[]; errors: number; wallMs: number }> {
  const latencies: number[] = [];
  let errors = 0;
  let issued = 0;
  const wallStart = performance.now();

  async function worker(): Promise<void> {
    while (true) {
      const i = issued++;
      if (i >= total) return;
      const t0 = performance.now();
      try {
        await fetcher(i);
        latencies.push(performance.now() - t0);
      } catch {
        errors++;
      }
    }
  }

  const workers = Array.from({ length: Math.max(1, concurrency) }, () =>
    worker(),
  );
  await Promise.allSettled(workers);
  const wallMs = performance.now() - wallStart;
  return { latencies, errors, wallMs };
}

function summarize(
  endpoint: string,
  N: number,
  C: number,
  latencies: number[],
  errors: number,
  wallMs: number,
): CellResult {
  const sorted = latencies.slice().sort((a, b) => a - b);
  const ops = sorted.length;
  return {
    endpoint,
    N,
    C,
    ops,
    errors,
    wall_ms: Math.round(wallMs * 1000) / 1000,
    throughput_per_sec:
      wallMs > 0 ? Math.round((ops / (wallMs / 1000)) * 100) / 100 : 0,
    p50_ms: Math.round(pXX(sorted, 50) * 1000) / 1000,
    p90_ms: Math.round(pXX(sorted, 90) * 1000) / 1000,
    p99_ms: Math.round(pXX(sorted, 99) * 1000) / 1000,
    min_ms: ops > 0 ? Math.round(sorted[0]! * 1000) / 1000 : NaN,
    max_ms: ops > 0 ? Math.round(sorted[ops - 1]! * 1000) / 1000 : NaN,
  };
}

async function seedMemories(
  request: LoadRequest,
  count: number,
  rng: () => number,
  seedConcurrency = 32,
): Promise<{ seeded: number; errors: number; wallMs: number }> {
  let issued = 0;
  let seeded = 0;
  let errors = 0;
  const t0 = performance.now();
  async function worker(): Promise<void> {
    while (true) {
      const i = issued++;
      if (i >= count) return;
      const body = JSON.stringify({
        content: buildContent(rng, i),
        type: "observation",
      });
      try {
        const res = await request("/agentmemory/remember", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(30_000),
        });
        if (res.ok) {
          seeded++;
        } else {
          errors++;
        }
        // drain body to free the socket
        await res.text().catch(() => "");
      } catch {
        errors++;
      }
    }
  }
  await Promise.allSettled(
    Array.from({ length: seedConcurrency }, () => worker()),
  );
  return { seeded, errors, wallMs: performance.now() - t0 };
}

async function measureRemember(
  request: LoadRequest,
  rng: () => number,
  N: number,
  C: number,
  ops: number,
): Promise<CellResult> {
  const { latencies, errors, wallMs } = await driveLoad(C, ops, async (i) => {
    const body = JSON.stringify({
      content: buildContent(rng, N + i),
      type: "observation",
    });
    const res = await request("/agentmemory/remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    await res.text().catch(() => "");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  });
  return summarize("POST /agentmemory/remember", N, C, latencies, errors, wallMs);
}

async function measureSmartSearch(
  request: LoadRequest,
  rng: () => number,
  N: number,
  C: number,
  ops: number,
): Promise<CellResult> {
  const queries = Array.from({ length: 32 }, (_, i) => buildContent(rng, i));
  const { latencies, errors, wallMs } = await driveLoad(C, ops, async (i) => {
    const body = JSON.stringify({
      query: queries[i % queries.length],
      limit: 5,
    });
    const res = await request("/agentmemory/smart-search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    await res.text().catch(() => "");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  });
  return summarize(
    "POST /agentmemory/smart-search",
    N,
    C,
    latencies,
    errors,
    wallMs,
  );
}

async function measureMemoriesLatest(
  request: LoadRequest,
  N: number,
  C: number,
  ops: number,
): Promise<CellResult> {
  const { latencies, errors, wallMs } = await driveLoad(C, ops, async () => {
    const res = await request("/agentmemory/memories?latest=true", {
      method: "GET",
      signal: AbortSignal.timeout(30_000),
    });
    await res.text().catch(() => "");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  });
  return summarize(
    "GET /agentmemory/memories?latest=true",
    N,
    C,
    latencies,
    errors,
    wallMs,
  );
}

interface RunReport {
  schema_version: 1;
  generated_at: string;
  git_sha: string;
  base_url: string;
  seed: number;
  matrix: { N: number[]; C: number[] };
  ops_per_cell: number;
  cells: CellResult[];
  notes: string;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  console.log(
    `[load-100k] base=${cfg.baseUrl} N=${cfg.Ns.join(",")} C=${cfg.Cs.join(",")} ops/cell=${cfg.opsPerCell} seed=${cfg.seed}`,
  );

  let daemon: ChildProcess | null = null;
  if (cfg.autoStart) {
    console.log("[load-100k] AGENTMEMORY_BENCH_AUTOSTART=1 — spawning daemon");
    daemon = maybeStartDaemon();
  }

  try {
    console.log("[load-100k] waiting for /agentmemory/livez (timeout 30s)");
    await waitForLivez(cfg.request, 30_000);

    const cells: CellResult[] = [];
    // N sorted ascending so each cell builds on the previous seed work.
    const sortedNs = cfg.Ns.slice().sort((a, b) => a - b);
    let seededSoFar = 0;
    for (const N of sortedNs) {
      const delta = N - seededSoFar;
      if (delta > 0) {
        console.log(
          `[load-100k] seeding ${delta} memories (target N=${N})`,
        );
        const rng = mulberry32(cfg.seed + seededSoFar);
        const seedRes = await seedMemories(cfg.request, delta, rng);
        seededSoFar += seedRes.seeded;
        console.log(
          `[load-100k]   seeded=${seedRes.seeded} errors=${seedRes.errors} wall=${(
            seedRes.wallMs / 1000
          ).toFixed(2)}s`,
        );
        if (seedRes.errors > 0 && seedRes.seeded === 0) {
          throw new Error(
            `seeding produced 0 successes and ${seedRes.errors} errors — daemon misconfigured`,
          );
        }
      }

      for (const C of cfg.Cs) {
        const probeRng = mulberry32(cfg.seed ^ (N * 0x9e3779b1) ^ C);

        console.log(`[load-100k] cell N=${N} C=${C} remember`);
        const remember = await measureRemember(
          cfg.request,
          probeRng,
          N,
          C,
          cfg.opsPerCell,
        );
        cells.push(remember);

        console.log(`[load-100k] cell N=${N} C=${C} smart-search`);
        const search = await measureSmartSearch(
          cfg.request,
          mulberry32(cfg.seed ^ (N * 0x85ebca77) ^ C),
          N,
          C,
          cfg.opsPerCell,
        );
        cells.push(search);

        console.log(`[load-100k] cell N=${N} C=${C} memories?latest=true`);
        const memories = await measureMemoriesLatest(
          cfg.request,
          N,
          C,
          cfg.opsPerCell,
        );
        cells.push(memories);
      }
    }

    const report: RunReport = {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      git_sha: shortGitSha(),
      base_url: cfg.baseUrl,
      seed: cfg.seed,
      matrix: { N: sortedNs, C: cfg.Cs.slice() },
      ops_per_cell: cfg.opsPerCell,
      cells,
      notes:
        "Single-process load harness. Latency in milliseconds. " +
        "Throughput is wall-clock ops/sec for the cell (concurrent in-flight = C).",
    };

    mkdirSync(cfg.outDir, { recursive: true });
    const outPath = join(cfg.outDir, `load-100k-${report.git_sha}.json`);
    writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`[load-100k] wrote ${outPath} (${cells.length} cells)`);

    // Compact table to stdout for the verification commit.
    console.log("");
    console.log(
      [
        "endpoint".padEnd(40),
        "N".padStart(8),
        "C".padStart(4),
        "ops".padStart(6),
        "err".padStart(4),
        "p50_ms".padStart(8),
        "p90_ms".padStart(8),
        "p99_ms".padStart(8),
        "tp/s".padStart(9),
      ].join(" "),
    );
    for (const c of cells) {
      console.log(
        [
          c.endpoint.padEnd(40),
          String(c.N).padStart(8),
          String(c.C).padStart(4),
          String(c.ops).padStart(6),
          String(c.errors).padStart(4),
          c.p50_ms.toFixed(2).padStart(8),
          c.p90_ms.toFixed(2).padStart(8),
          c.p99_ms.toFixed(2).padStart(8),
          c.throughput_per_sec.toFixed(2).padStart(9),
        ].join(" "),
      );
    }
  } finally {
    if (daemon) {
      daemon.kill("SIGTERM");
      // give it 2s to exit cleanly before SIGKILL
      await new Promise<void>((resolveFn) => {
        const t = setTimeout(() => {
          try {
            daemon!.kill("SIGKILL");
          } catch {
            /* already dead */
          }
          resolveFn();
        }, 2000);
        daemon!.once("exit", () => {
          clearTimeout(t);
          resolveFn();
        });
      });
    }
  }
}

main().catch((err) => {
  console.error("[load-100k] failed:", err instanceof Error ? err.stack : err);
  process.exit(1);
});
