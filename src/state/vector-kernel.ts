import { createRequire } from "node:module";

type Dot6 = (
  query: Float32Array, a: Float32Array, b: Float32Array, c: Float32Array,
  d: Float32Array, e: Float32Array, f: Float32Array, out: Float64Array,
) => boolean;

type Scan = {
  (query: Float32Array, upload: Float32Array | null, out: Float64Array, start: number): boolean;
  (): void;
};

export class CudaKernel {
  readonly backend = "cuda";
  private resident: WeakRef<Float32Array>[] = [];

  constructor(private readonly scan: Scan) {}

  score(query: Float32Array, rows: readonly { embedding: Float32Array }[]): Float64Array {
    // The index owns immutable rows. Replacement, filtering and reorder all
    // change this identity sequence. Never key a device cache by ID alone.
    let first = 0;
    let end = rows.length;
    if (this.resident.length === end) {
      while (first < end && this.resident[first].deref() === rows[first].embedding) first++;
      while (end > first && this.resident[end - 1].deref() === rows[end - 1].embedding) end--;
    }
    let matrix: Float32Array | null = null;
    if (first < end) {
      matrix = end === first + 1 ? rows[first].embedding : new Float32Array((end - first) * query.length);
      this.resident.length = rows.length;
      for (let i = first; i < end; i++) {
        if (matrix !== rows[i].embedding) matrix.set(rows[i].embedding, (i - first) * query.length);
        this.resident[i] = new WeakRef(rows[i].embedding);
      }
    }
    const out = new Float64Array(rows.length);
    if (!this.scan(query, matrix, out, matrix ? first : 0)) throw new Error("CUDA vector scoring failed");
    return out;
  }

  clear(): void {
    this.resident.length = 0;
    this.scan();
  }
}

export type VectorKernel = { backend: "rust" | "blood"; dot6: Dot6 } | CudaKernel;

export function loadVectorKernel(): VectorKernel | undefined {
  const backend = process.env.AGENTMEMORY_VECTOR_BACKEND;
  if (backend !== "rust" && backend !== "blood" && backend !== "cuda") return;
  if (backend === "cuda" && process.platform !== "linux") return;
  // Resolve only this package's own build, never the caller's working directory.
  const root = new URL(".", import.meta.url).pathname.endsWith("/src/state/") ? "../.." : "..";
  const addon = `${root}/native/vector/dist/${process.platform}-${process.arch}-${backend}.node`;
  try {
    const native = createRequire(import.meta.url)(addon);
    if (typeof native !== "function") return;
    if (backend === "cuda") return new CudaKernel(native());
    return { backend, dot6: native };
  } catch {
    // The optional binary or a visible device may be missing.
  }
}
