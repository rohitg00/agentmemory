import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VectorIndex } from "../src/state/vector-index.js";
import * as kernels from "../src/state/vector-kernel.js";

const width = 1536;
const requireNative = process.env.AGENTMEMORY_TEST_NATIVE === "1";

function vector(seed: number) {
  return Float32Array.from({ length: width }, (_, i) => Math.sin((i + 1) * seed));
}

function indexFor(backend?: string) {
  vi.stubEnv("AGENTMEMORY_VECTOR_BACKEND", backend);
  return new VectorIndex();
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("keeps Node as the default and rejects unknown backend names", () => {
  expect(indexFor().backend).toBe("node");
  expect(indexFor("../unknown").backend).toBe("node");
});

it("recomputes a failed batch and stops calling the failed backend", () => {
  const reference = indexFor("node");
  const dot6 = vi.fn(() => { throw new Error("native scoring failed"); });
  vi.spyOn(kernels, "loadVectorKernel").mockReturnValue({ backend: "rust", dot6 });
  const candidate = indexFor("rust");
  for (let i = 1; i <= 13; i++) {
    const row = vector(i);
    for (const index of [reference, candidate]) index.add("obs_" + i, "session", row);
  }
  for (const query of [vector(4), vector(8)]) {
    expect(candidate.search(query)).toEqual(reference.search(query));
  }
  expect(dot6).toHaveBeenCalledTimes(1);
  expect(candidate.backend).toBe("node");
});

describe.each(["rust", "blood"])("%s vector scoring", backend => {
  const addon = fileURLToPath(new URL(
    `../native/vector/dist/${process.platform}-${process.arch}-${backend}.node`, import.meta.url,
  ));

  it("preserves exact scores, ties and filtered order through updates and restore", () => {
    const reference = indexFor("node");
    const candidate = indexFor(backend);
    const query = new Float32Array(width + 2).fill(NaN).subarray(1, width + 1);
    query.set(vector(0.25));
    for (let i = 0; i < 211; i++) {
      const id = (i % 2 ? "obs_" : "mem_") + i;
      const values = i % 23 === 0 ? query : vector(i + 1);
      for (const index of [reference, candidate]) index.add(id, "session", values);
    }
    expect(candidate.search(query, 4)).toEqual(reference.search(query, 4));
    expect(candidate.search(query, 211)).toEqual(reference.search(query, 211));
    expect(candidate.search(query, 20, "memory")).toEqual(reference.search(query, 20, "memory"));
    for (const index of [reference, candidate]) {
      index.remove("mem_0");
      index.add("obs_23", "updated", query.map(n => -n));
      index.add("obs_5", "zero", new Float32Array(width));
      index.add("mem_8", "wrong width", query.subarray(1));
      index.add("obs_15", "nonfinite", vector(2).fill(NaN, 0, 1));
    }
    const restored = indexFor(backend);
    restored.restoreFrom(candidate);
    candidate.clear();
    expect(restored.search(query, 211)).toEqual(reference.search(query, 211));
    const zero = new Float32Array(width);
    expect(restored.search(zero)).toEqual(reference.search(zero));
    function filtered(index: VectorIndex) {
      const mutable = query.slice();
      return index.search(mutable, 211, "observation", id => id === "mem_2" ? "observation" : undefined, id => {
        if (id === "obs_3") {
          mutable.fill(0);
          index.add("obs_1", "already visited", zero);
          index.add("obs_7", "upcoming", query);
        }
        return id !== "obs_9";
      });
    }
    expect(filtered(restored)).toEqual(filtered(reference));
    expect(reference.backend).toBe("node");
    const expected = requireNative || existsSync(addon) ? backend : "node";
    expect(candidate.backend).toBe(expected);
    expect(restored.backend).toBe(expected);
  });

  it.runIf(requireNative)("honors view offsets and rejects invalid buffers before scoring", () => {
    const dot6 = createRequire(import.meta.url)(addon);
    const row = new Float32Array(width + 2).fill(NaN).subarray(1, width + 1).fill(1);
    const storage = new Float64Array(8);
    const out = storage.subarray(1, 7);
    expect(dot6(row, row, row, row, row, row, row, out)).toBe(true);
    expect([...storage]).toEqual([0, width, width, width, width, width, width, 0]);
    expect(() => dot6(row, row, row, row, row, row, row.subarray(1), out)).toThrow();
    expect(() => dot6(new Uint32Array(width), row, row, row, row, row, row, out)).toThrow();
    expect(() => dot6(row, row, row, row, row, row, row, out.subarray(1))).toThrow();
    expect(() => dot6(row, row, row, row, row, row, row, new Float32Array(6))).toThrow();
    const shared = new Float32Array(new SharedArrayBuffer(row.byteLength));
    expect(() => dot6(shared, row, row, row, row, row, row, out)).toThrow();
    const sharedOut = new Float64Array(new SharedArrayBuffer(out.byteLength));
    expect(() => dot6(row, row, row, row, row, row, row, sharedOut)).toThrow();
    const detached = row.slice();
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    expect(() => dot6(detached, row, row, row, row, row, row, out)).toThrow();
    expect(() => dot6(row)).toThrow();
  });
});
