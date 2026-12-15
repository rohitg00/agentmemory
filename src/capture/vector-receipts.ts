import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getEnvVar } from "../config.js";
import { observationEmbedText } from "../state/memory-utils.js";
import type { VectorIndex } from "../state/vector-index.js";
import type { CompressedObservation, EmbeddingProvider } from "../types.js";
import { VERSION } from "../version.js";
import { isCaptureKey } from "./event-record.js";

// Local model weights can be replaced in place without changing a configured model ID.
const SUPPORTED = new Set(["openai", "openrouter", "voyage", "cohere", "gemini"]);
const MAX_ENTRIES = 256;
const MAX_DIMENSIONS = 4096;
const MAX_AGE_MS = 60 * 60_000;
const FILE = /^([0-9a-f]{64})\.([0-9a-f]{24})\.vec$/;

function discard(path: string): boolean {
  try { unlinkSync(path); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function digest(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

// The iii file store can acknowledge a pending-log write before its next disk flush.
// A receipt can supply the embedding only after the authoritative capture reappears.
export class CaptureVectors {
  private readonly files = new Map<string, { path: string; nonce: Buffer; timer: NodeJS.Timeout }>();
  private writesDisabled = false;
  readonly #key: Buffer;
  readonly #provider: EmbeddingProvider;

  private constructor(
    private readonly dir: string,
    secret: string,
    provider: EmbeddingProvider,
    private readonly ttl: number,
  ) {
    this.#provider = provider;
    this.#key = createHmac("sha256", secret).update(JSON.stringify([
      "capture-vector-v1", dir, VERSION, provider.name, provider.dimensions,
      provider.name === "openai" ? [
        getEnvVar("OPENAI_EMBEDDING_MODEL"),
        getEnvVar("OPENAI_EMBEDDING_BASE_URL") || getEnvVar("OPENAI_BASE_URL"),
        getEnvVar("OPENAI_API_VERSION"),
      ] : provider.name === "openrouter" ? getEnvVar("OPENROUTER_EMBEDDING_MODEL") : null,
    ])).digest();
  }

  static open(dataDir: string, secret: string, provider: EmbeddingProvider | null, ttl: number): CaptureVectors | undefined {
    const dir = join(dataDir, "capture-vectors");
    try {
      const cache = provider && SUPPORTED.has(provider.name) && secret.trim() && ttl > 0 &&
        Number.isInteger(provider.dimensions) && provider.dimensions > 0 && provider.dimensions <= MAX_DIMENSIONS
        ? new CaptureVectors(dir, secret, provider, Math.min(ttl, MAX_AGE_MS)) : undefined;
      if (cache) mkdirSync(dir, { mode: 0o700, recursive: true });
      if (!lstatSync(dir).isDirectory()) return;
      for (const name of readdirSync(dir)) {
        const match = FILE.exec(name);
        if (!match) continue;
        const [, id, nonce] = match;
        const path = join(dir, name);
        const stat = lstatSync(path);
        const remaining = stat.mtimeMs + MAX_AGE_MS - Date.now();
        if (!cache || !stat.isFile() || stat.size !== 16 + 4 * cache.#provider.dimensions ||
            remaining <= 0 || cache.files.size >= MAX_ENTRIES) {
          if (!discard(path) && cache) cache.writesDisabled = true;
          continue;
        }
        cache.track(id, path, Buffer.from(nonce, "hex"), Math.min(remaining, Math.max(cache.ttl, 60_000)));
      }
      return cache;
    } catch {
      return undefined;
    }
  }

  private track(id: string, path: string, nonce: Buffer, ttl: number): void {
    this.drop(id);
    const timer = setTimeout(() => this.drop(id, true), ttl).unref();
    this.files.set(id, { path, nonce, timer });
  }

  private drop(id: string, expired = false): void {
    const file = this.files.get(id);
    if (!file) return;
    this.files.delete(id);
    clearTimeout(file.timer);
    if (expired) {
      void unlink(file.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") this.writesDisabled = true;
      });
    } else if (!discard(file.path)) this.writesDisabled = true;
  }

  remove(id: string): void {
    if (this.files.size) this.drop(digest(id));
  }

  clear(): void {
    for (const id of this.files.keys()) this.drop(id);
  }

  close(): void {
    this.writesDisabled = true;
    this.clear();
  }

  private binding(obs: CompressedObservation): Buffer {
    return Buffer.from(JSON.stringify([obs.id, obs.sessionId, obs.captureKey, obs.agentId, observationEmbedText(obs)]));
  }

  async save(obs: CompressedObservation, provider: EmbeddingProvider | null, vector: Float32Array): Promise<void> {
    if (this.writesDisabled || provider !== this.#provider || !isCaptureKey(obs.captureKey) || vector.length !== provider.dimensions ||
        this.files.size >= MAX_ENTRIES || !vector.every(Number.isFinite)) return;
    const id = digest(obs.id);
    let path: string | undefined;
    try {
      const nonce = randomBytes(12);
      path = join(this.dir, id + "." + nonce.toString("hex") + ".vec");
      const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
      cipher.setAAD(this.binding(obs));
      const bytes = Buffer.concat([cipher.update(vector), cipher.final(), cipher.getAuthTag()]);
      this.track(id, path, nonce, this.ttl);
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      if (this.files.get(id)?.path !== path && !discard(path)) this.writesDisabled = true;
    } catch {
      if (!path) return;
      if (this.files.get(id)?.path === path) this.drop(id);
      else if (!discard(path)) this.writesDisabled = true;
    }
  }

  restore(index: VectorIndex, obs: CompressedObservation, provider: EmbeddingProvider | null): boolean {
    if (provider !== this.#provider || !this.files.size || !isCaptureKey(obs.captureKey) || index.has(obs.id)) return false;
    const id = digest(obs.id);
    const file = this.files.get(id);
    if (!file) return false;
    try {
      const size = 16 + 4 * provider.dimensions;
      const data = Buffer.alloc(size);
      let remaining: number;
      const fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        remaining = stat.mtimeMs + MAX_AGE_MS - Date.now();
        if (remaining <= 0 || !stat.isFile() || stat.size !== size || readSync(fd, data) !== size) throw new Error("Invalid receipt");
      } finally {
        closeSync(fd);
      }
      const decipher = createDecipheriv("aes-256-gcm", this.#key, file.nonce);
      decipher.setAAD(this.binding(obs));
      decipher.setAuthTag(data.subarray(-16));
      const bytes = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]);
      const vector = new Float32Array(bytes.buffer, bytes.byteOffset, provider.dimensions);
      if (!vector.every(Number.isFinite)) throw new Error("Invalid vector");
      clearTimeout(file.timer);
      file.timer = setTimeout(() => this.drop(id, true), Math.min(this.ttl, remaining)).unref();
      index.add(obs.id, obs.sessionId, vector);
      return true;
    } catch {
      this.drop(id);
      return false;
    }
  }
}
