import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { VectorIndex } from "../src/state/vector-index.js";
import * as kernels from "../src/state/vector-kernel.js";

const hardware = process.env.AGENTMEMORY_TEST_CUDA === "1";
const vector = (seed: number, width = 384) =>
  Float32Array.from({ length: width }, (_, i) => Math.sin((i + 1) * seed));

function index(backend: string) {
  vi.stubEnv("AGENTMEMORY_VECTOR_BACKEND", backend);
  return new VectorIndex();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function simulate(fail = false) {
  let resident: Float32Array | undefined;
  const uploads: number[] = [];
  // The same inputs exercise the native driver in the opt-in hardware suite.
  const scan = ((q?: Float32Array, matrix?: Float32Array, out?: Float64Array, start = 0) => {
    if (!q || !out) {
      resident = undefined;
      return;
    }
    uploads.push(matrix ? matrix.length / q.length : 0);
    if (fail) return false;
    if (matrix) {
      if (matrix.length === out.length * q.length) resident = matrix;
      else resident!.set(matrix, start * q.length);
    }
    if (!resident) throw new Error("Device cache empty");
    for (let row = 0; row < out.length; row++) {
      for (let i = 0; i < q.length; i++) out[row] += q[i] * resident[row * q.length + i];
    }
    return true;
  }) as ConstructorParameters<typeof kernels.CudaKernel>[0];
  vi.spyOn(kernels, "loadVectorKernel").mockReturnValue(new kernels.CudaKernel(scan));
  return uploads;
}

it("falls back on the original batch without revisiting a predicate", () => {
  const cpu = index("node");
  const uploads = simulate(true);
  const gpu = index("cuda");
  for (let i = 0; i < 1040; i++) {
    const row = vector(i + 1);
    cpu.add(String(i), "s", row);
    gpu.add(String(i), "s", row);
  }
  const seen = vi.fn(() => true);
  const wanted = cpu.search(vector(111));
  expect(gpu.search(vector(111), 20, "all", undefined, seen)).toEqual(wanted);
  expect(seen).toHaveBeenCalledTimes(1040);
  expect(gpu.backend).toBe("node");
  expect(gpu.cudaScoredRows).toBe(0);
  expect(gpu.search(vector(111))).toEqual(wanted);
  expect(uploads).toEqual([1040]);
});

it.each([384, 1537])("matches Node on %i-wide filtered rows, replacements and ties", width => {
  const cpu = index("node");
  const uploads = hardware ? null : simulate();
  const gpu = index("cuda");
  const both = [cpu, gpu];
  const query = vector(0.5, width);
  for (let i = 0; i < 1041; i++) {
    const row = i % 17 === 0 ? query : vector(i + 1, width);
    for (const target of both) target.add("mem_" + i, "s", row);
  }
  const check = (q: Float32Array, skip: string) => {
    const search = (target: VectorIndex) =>
      target.search(q, 1041, "memory", () => "memory", id => id !== skip);
    expect(search(gpu)).toEqual(search(cpu));
    expect(gpu.backend).toBe("cuda");
  };
  check(query, "mem_1");
  check(vector(2, width), "mem_1");
  check(query, "mem_2");
  for (const target of both) target.add("mem_5", "new", query);
  check(query, "mem_2");
  expect(gpu.cudaScoredRows).toBe(1040 * 4);
  if (uploads) expect(uploads).toEqual([1040, 0, 1, 1]);
  for (const target of both) {
    target.remove("mem_3");
    target.add("mem_3", "back", query);
    target.add("mem_8", "zero", new Float32Array(width));
    target.add("mem_9", "wrong", query.subarray(1));
    target.add("mem_10", "bad", query.slice().fill(NaN, 0, 1));
  }
  check(query, "mem_1");
  const before = gpu.cudaScoredRows;
  check(new Float32Array(width), "mem_1");
  expect(gpu.cudaScoredRows).toBe(before);
  gpu.clear();
  gpu.restoreFrom(cpu);
  check(query, "mem_1");
  expect(gpu.cudaScoredRows).toBeGreaterThan(before);
});

it("keeps small filtered sets on CPU and handles a changing predicate once", () => {
  const cpu = index("node");
  const uploads = simulate();
  const gpu = index("cuda");
  for (let i = 0; i < 1040; i++) {
    const values = vector(i + 1);
    for (const target of [cpu, gpu]) target.add(String(i), "s", values);
  }
  expect(gpu.search(vector(1), 3, "all", undefined, id => +id < 10)).toEqual(
    cpu.search(vector(1), 3, "all", undefined, id => +id < 10));
  expect(uploads).toEqual([]);
  function filtered(target: VectorIndex) {
    const q = vector(3);
    return target.search(q, 8, "all", undefined, id => {
      if (id === "3") {
        q.fill(0);
        target.add("2", "previous", vector(7));
        target.add("8", "next", vector(3));
      }
      return true;
    });
  }
  expect(filtered(gpu)).toEqual(filtered(cpu));
  expect(uploads).toEqual([1040]);
});

it("keeps a bounded GPU prefix and scores the CPU tail in insertion order", () => {
  const cpu = index("node");
  if (!hardware) simulate();
  const gpu = index("cuda");
  const query = vector(31, 128);
  for (let i = 0; i < 8192 + 257; i++) {
    const row = i % 2 ? query : vector(i + 1, 128);
    for (const target of [cpu, gpu]) target.add(String(i), "s", row);
  }
  expect(gpu.search(query, 5)).toEqual(cpu.search(query, 5));
  expect(gpu.cudaScoredRows).toBe(8192);
  for (const target of [cpu, gpu]) {
    target.remove("0");
    target.remove("1");
  }
  expect(gpu.search(query, 5)).toEqual(cpu.search(query, 5));
  expect(gpu.cudaScoredRows).toBe(8192 * 2);
});

it.runIf(hardware)("rejects invalid CUDA buffers and stale cache dimensions", () => {
  const scan = createRequire(import.meta.url)(`../native/vector/dist/linux-${process.arch}-cuda.node`)();
  const q = Float32Array.of(99, 1, 2, -3).subarray(1);
  const rows = Float32Array.of(99, 1, 2, -3, 1, 2, 3, 2, 3, 4).subarray(1);
  const out = new Float64Array(5);
  expect(scan(q, rows, out.subarray(1, 4))).toBe(true);
  expect([...out]).toEqual([0, 14, -4, -4, 0]);
  expect(() => scan(q, rows, out)).toThrow();
  expect(() => scan(q, rows, out.subarray(1, 4), 1)).toThrow();
  expect(() => scan(q, rows, out, NaN)).toThrow();
  expect(() => scan(q, q, out, -1)).toThrow();
  expect(() => scan(q, rows, new Float32Array(3))).toThrow();
  expect(() => scan(new Float32Array(new SharedArrayBuffer(12)), rows, out.subarray(1, 4))).toThrow();
  expect(scan(q, null, out)).toBe(false);
  expect(scan(q, null, out.subarray(1, 4))).toBe(false);
});
