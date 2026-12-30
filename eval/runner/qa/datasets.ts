import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { parseRetryAfter } from "../../../src/providers/_fetch.js";
import { repositoryRoot } from "../fingerprint.js";

export interface DatasetSpec {
  name: string;
  url: string;
  revision: string;
  file: string;
  sha256: string;
  bytes: number;
  defaultPath: string;
}

export interface DatasetReceipt {
  name: string;
  url: string;
  revision: string;
  file: string;
  expectedSha256: string;
  sha256: string;
  bytes: number;
  pinned: boolean;
  downloaded: boolean;
}

export interface DatasetBundleReceipt {
  name: string;
  revision: string;
  files: DatasetReceipt[];
  pinned: boolean;
}

export const LONGMEMEVAL_S: DatasetSpec = {
  name: "LongMemEval-S (cleaned)",
  url: "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json",
  revision: "xiaowu0162/longmemeval-cleaned@98d7416c24c778c2fee6e6f3006e7a073259d48f",
  file: "longmemeval_s_cleaned.json",
  sha256: "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442",
  bytes: 277_383_467,
  defaultPath: resolve(repositoryRoot, "eval/data/longmemeval/longmemeval_s_cleaned.json"),
};

export const LOCOMO10: DatasetSpec = {
  name: "LoCoMo-10",
  url: "https://raw.githubusercontent.com/snap-research/locomo/cbfbc1dba6bc53d00625212a0f22d55ffee7c1fc/data/locomo10.json",
  revision: "snap-research/locomo@cbfbc1dba6bc53d00625212a0f22d55ffee7c1fc",
  file: "locomo10.json",
  sha256: "79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4",
  bytes: 2_805_274,
  defaultPath: resolve(repositoryRoot, "eval/data/locomo/locomo10.json"),
};

export async function streamDigest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export interface EnsureOptions {
  download: boolean;
  allowUnpinned: boolean;
  fetchImpl?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
}

const transientCodes = new Set([
  "EPIPE", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

function networkFailure(error: unknown) {
  // Node fetch wraps socket errors in a TypeError. The body stream can also fail directly.
  for (const cause of [error, error instanceof Error ? error.cause : undefined]) {
    if (cause && typeof cause === "object" && "code" in cause &&
        typeof cause.code === "string" && transientCodes.has(cause.code)) return cause.code;
  }
}

async function downloadDataset(spec: DatasetSpec, partial: string, { fetchImpl = fetch, wait = delay }: EnsureOptions) {
  const message = "Download of " + spec.name + " (" + spec.file + ") failed with ";
  for (let attempt = 1; ; attempt++) {
    let waitMs = 1000 * 2 ** (attempt - 1);
    let failure: Error;
    try {
      const response = await fetchImpl(spec.url);
      if (response.ok && response.body) {
        const source = Readable.fromWeb(response.body as unknown as WebReadableStream);
        const output = createWriteStream(partial);
        // On Node 20 a failed body can reject pipeline while the file is still opening.
        const closed = new Promise<void>(resolve => output.once("close", resolve));
        await pipeline(source, output).finally(() => closed);
        return;
      }
      await response.body?.cancel().catch(() => {});
      failure = new Error(message + "HTTP " + response.status);
      waitMs = parseRetryAfter(response.headers.get("retry-after")) ?? waitMs;
      if (waitMs > 60_000 || ![408, 429, 500, 502, 503, 504].includes(response.status)) throw failure;
    } catch (cause) {
      const code = networkFailure(cause);
      if (!code) throw cause;
      failure = new Error(message + code, { cause });
    }
    if (attempt >= 3) throw failure;
    console.warn(failure.message + ". Retrying in " + waitMs + " ms.");
    await wait(waitMs);
  }
}

export async function ensureDataset(spec: DatasetSpec, path: string, options: EnsureOptions): Promise<DatasetReceipt & { path: string }> {
  const target = resolve(path);
  let downloaded = false;
  if (!existsSync(target)) {
    if (!options.download) throw new Error(spec.name + " not found at " + target + "; download it from " + spec.url);
    mkdirSync(dirname(target), { recursive: true });
    const partial = target + "." + process.pid + "-" + randomUUID() + ".partial";
    try {
      await downloadDataset(spec, partial, options);
      const digest = await streamDigest(partial);
      if (digest !== spec.sha256 && !options.allowUnpinned) {
        throw new Error(spec.name + " download has SHA256 " + digest + ", expected " + spec.sha256);
      }
      renameSync(partial, target);
    } finally {
      rmSync(partial, { force: true });
    }
    downloaded = true;
  }
  const sha256 = await streamDigest(target);
  const pinned = sha256 === spec.sha256;
  if (!pinned && !options.allowUnpinned) {
    throw new Error(target + " has SHA256 " + sha256 + ", expected " + spec.sha256 + " (" + spec.revision +
      "); pass --allow-unpinned to run anyway without a comparable score");
  }
  return { path: target, name: spec.name, url: spec.url, revision: spec.revision, file: spec.file,
    expectedSha256: spec.sha256, sha256, bytes: statSync(target).size, pinned, downloaded };
}
