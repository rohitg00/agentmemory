import { describe, expect, it, vi } from "vitest";
import { availableParallelism } from "node:os";
import { cpuCoreCount, normalizeCpuPercent, registerHealthMonitor } from "../src/health/monitor.js";
import { KV } from "../src/state/schema.js";
import type { HealthSnapshot } from "../src/types.js";

const coreCount = vi.hoisted(() => ({ value: 8 }));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    availableParallelism: () => coreCount.value,
  };
});

describe("normalizeCpuPercent", () => {
  it("divides single-core percent by the core count", () => {
    expect(normalizeCpuPercent(244, 16)).toBeCloseTo(15.25, 2);
  });

  it("clamps a zero or bogus core count to 1 rather than dividing by zero", () => {
    expect(normalizeCpuPercent(50, 0)).toBe(50);
  });

  it("uses the available parallelism by default", () => {
    expect(normalizeCpuPercent(availableParallelism() * 100)).toBeCloseTo(100, 2);
  });
});

describe("cpuCoreCount", () => {
  it("reports the available parallelism", () => {
    expect(cpuCoreCount()).toBe(8);
  });

  it("clamps a zero parallelism to 1", () => {
    coreCount.value = 0;
    try {
      expect(cpuCoreCount()).toBe(1);
    } finally {
      coreCount.value = 8;
    }
  });
});

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
  };
}

function mockSdk() {
  return {
    trigger: async () => ({ workers: [] }),
    getConnectionState: vi.fn(() => "connected"),
  };
}

async function waitForSnapshot(
  kv: ReturnType<typeof mockKV>,
): Promise<HealthSnapshot> {
  for (let i = 0; i < 50; i++) {
    const snapshot = await kv.get<HealthSnapshot>(KV.health, "latest");
    if (snapshot) return snapshot;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("collectHealth did not persist a snapshot in time");
}

describe("registerHealthMonitor producer wiring", () => {
  it("does not keep a worker alive solely to collect health snapshots", () => {
    const schedule = vi.spyOn(globalThis, "setInterval");
    const { stop } = registerHealthMonitor(mockSdk() as never, mockKV() as never);
    try {
      const timers = schedule.mock.results.map(result => result.value as NodeJS.Timeout);
      expect(timers.length).toBeGreaterThan(0);
      for (const timer of timers) expect(timer.hasRef()).toBe(false);
    } finally {
      stop();
      schedule.mockRestore();
    }
  });

  it("reads the current connection state on every health snapshot", async () => {
    vi.useFakeTimers();
    const sdk = mockSdk();
    const kv = mockKV();
    sdk.getConnectionState.mockReturnValueOnce("reconnecting").mockReturnValueOnce("disconnected");
    const { stop } = registerHealthMonitor(sdk as never, kv as never);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(await kv.get(KV.health, "latest")).toMatchObject({
        connectionState: "reconnecting", alerts: expect.arrayContaining(["connection_reconnecting"]),
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await kv.get(KV.health, "latest")).toMatchObject({
        connectionState: "disconnected", status: "critical",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await kv.get(KV.health, "latest")).toMatchObject({ connectionState: "connected" });
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("persists a machine-relative cpu.percent with the divisor it used", async () => {
    const cpuUsageSpy = vi
      .spyOn(process, "cpuUsage")
      .mockReturnValueOnce({ user: 0, system: 0 } as NodeJS.CpuUsage)
      .mockReturnValueOnce({ user: 5_000_000, system: 0 } as NodeJS.CpuUsage);
    const dateNowSpy = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(1_000_000)
      .mockReturnValueOnce(1_001_000);

    const kv = mockKV();
    const sdk = mockSdk();
    const { stop } = registerHealthMonitor(sdk as never, kv as never);

    try {
      const snapshot = await waitForSnapshot(kv);

      expect(snapshot.cpu.cores).toBe(8);
      expect(snapshot.cpu.percent).toBeCloseTo(62.5, 2);
    } finally {
      stop();
      cpuUsageSpy.mockRestore();
      dateNowSpy.mockRestore();
    }
  });
});
