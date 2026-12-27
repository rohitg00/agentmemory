import { describe, it, expect, vi } from "vitest";
import { OutOfTime, withLlmDeadline } from "../src/providers/_fetch.js";
import { ResilientProvider } from "../src/providers/resilient.js";
import type { MemoryProvider } from "../src/types.js";

// Tracks how many calls are inside the provider at once, which is the thing the
// upstream API actually rejects. Counting total calls would not discriminate.
function countingProvider(
  behaviour: (n: number) => Promise<string> = async () => "ok",
): MemoryProvider & { peak: number; calls: number } {
  let inFlight = 0;
  const state = {
    name: "counting",
    peak: 0,
    calls: 0,
    async compress(): Promise<string> {
      inFlight++;
      state.calls++;
      if (inFlight > state.peak) state.peak = inFlight;
      try {
        return await behaviour(state.calls);
      } finally {
        inFlight--;
      }
    },
    async summarize(): Promise<string> {
      return state.compress();
    },
  };
  return state;
}

function rateLimited(): Error {
  return new Error('OpenAI API error (429): {"error":"too many concurrent requests"}');
}

describe("ResilientProvider concurrency", () => {
  it.each([
    ["2", 2],
    ["0", 6],
    ["invalid", 6],
  ] as const)("uses a bounded worker concurrency limit for configuration %s", async (value, expected) => {
    vi.stubEnv("AGENTMEMORY_MAX_PROVIDER_CONCURRENCY", value);
    try {
      const inner = countingProvider();
      const provider = new ResilientProvider(inner);
      await Promise.all(Array.from({ length: 10 }, () => provider.compress("sys", "user")));
      expect(inner.peak).toBe(expected);
      expect(inner.calls).toBe(10);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shares capacity across image, compression and summary requests", async () => {
    const inner = countingProvider();
    inner.describeImage = () => inner.compress("image", "prompt");
    const provider = new ResilientProvider(inner, { maxConcurrent: 3 });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => [
        provider.compress("sys", "user"),
        provider.summarize("sys", "user"),
        provider.describeImage!("data", "image/png", "prompt"),
      ]).flat(),
    );
    expect(inner.peak).toBe(3);
    expect(inner.calls).toBe(24);
    expect(results.every((r) => r === "ok")).toBe(true);
  });

  it("skips expired queued requests without charging the breaker or leaking a slot", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const inner = countingProvider(async (n) => {
        if (n === 1) await hold;
        return "ok";
      });
      const provider = new ResilientProvider(inner, { maxConcurrent: 1 });
      const first = provider.compress("sys", "user");
      const expired = withLlmDeadline(Date.now() + 50, () => provider.summarize("sys", "stale"));
      await Promise.resolve();
      vi.advanceTimersByTime(100);
      release();
      await first;
      await expect(expired).rejects.toBeInstanceOf(OutOfTime);
      expect(provider.circuitState.failures).toBe(0);
      await expect(provider.compress("sys", "fresh")).resolves.toBe("ok");
      expect(inner.calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("frees expired queue entries while the only provider slot remains busy", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const inner = countingProvider(async () => { await hold; return "ok"; });
      const provider = new ResilientProvider(inner, { maxConcurrent: 1 });
      const first = provider.compress("sys", "busy");
      const stale = Promise.allSettled(Array.from({ length: 512 }, () =>
        withLlmDeadline(Date.now() + 50, () => provider.compress("sys", "stale")),
      ));
      await expect(withLlmDeadline(Date.now(), () => provider.compress("sys", "expired")))
        .rejects.toBeInstanceOf(OutOfTime);
      vi.advanceTimersByTime(50);
      const fresh = provider.compress("sys", "fresh");
      release();
      await expect(Promise.all([first, fresh])).resolves.toEqual(["ok", "ok"]);
      expect((await stale).every(r => r.status === "rejected" && r.reason instanceof OutOfTime)).toBe(true);
      expect(inner.calls).toBe(2);
      expect(provider.circuitState.failures).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases its slot when a call throws", async () => {
    const inner = countingProvider(async (n) => {
      if (n <= 2) throw new Error("boom");
      return "ok";
    });
    // maxConcurrent 1 is load-bearing here: at the default of 6 a leaked slot
    // would not deadlock, and the test would pass despite the bug.
    const provider = new ResilientProvider(inner, { maxConcurrent: 1 });

    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () => provider.compress("sys", "user")),
    );

    expect(settled).toHaveLength(5);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(3);
  });

  it("rejects calls past the queue cap without tripping the breaker", async () => {
    let release!: () => void;
    const gate = new Promise<string>((resolve) => {
      release = () => resolve("ok");
    });
    const inner = countingProvider(() => gate);
    const provider = new ResilientProvider(inner, { maxConcurrent: 1 });

    // One call in flight plus 512 queued fills the gate; the rest overflow.
    const calls = Array.from({ length: 516 }, () =>
      provider.compress("sys", "user"),
    );
    const overflow = await Promise.allSettled(calls.slice(513));
    release();
    const admitted = await Promise.allSettled(calls.slice(0, 513));

    expect(overflow.every((s) => s.status === "rejected")).toBe(true);
    expect(
      overflow.map((s) => (s as PromiseRejectedResult).reason.message),
    ).toEqual(["provider_queue_full", "provider_queue_full", "provider_queue_full"]);
    expect(admitted.every((s) => s.status === "fulfilled")).toBe(true);
    expect(inner.calls).toBe(513);
    expect(provider.circuitState.state).toBe("closed");
  });
});

describe("ResilientProvider rate limiting", () => {
  it("does not open the breaker on 429s", async () => {
    const inner = countingProvider(async (n) => {
      if (n <= 5) throw rateLimited();
      return "ok";
    });
    const provider = new ResilientProvider(inner);

    // Five, against a default failure threshold of three.
    for (let i = 0; i < 5; i++) {
      await provider.compress("sys", "user").catch(() => undefined);
    }

    expect(provider.circuitState.state).toBe("closed");
    await expect(provider.compress("sys", "user")).resolves.toBe("ok");
  });

  it("still opens the breaker on genuine failures", async () => {
    const inner = countingProvider(async () => {
      throw new Error("upstream exploded");
    });
    const provider = new ResilientProvider(inner);

    for (let i = 0; i < 3; i++) {
      await provider.compress("sys", "user").catch(() => undefined);
    }

    expect(provider.circuitState.state).toBe("open");
    await expect(provider.compress("sys", "user")).rejects.toThrow(
      "circuit_breaker_open",
    );
  });
});

describe("ResilientProvider rate-limit classification", () => {
  it.each([
    ['OpenAI API error (429): {"error":{"code":"rate_limit_exceeded","message":"Retry later or see billing for limits"}}', "closed"],
    ["HTTP 429 Too many requests. Check your plan and billing details.", "closed"],
    ['API error (429): {"error":{"code":"billing_hard_limit_reached"}}', "open"],
    ["HTTP 429 Billing is disabled", "open"],
  ])("distinguishes billing advice from account failures: %s", async (message, state) => {
    const inner = countingProvider(async () => { throw new Error(message); });
    const provider = new ResilientProvider(inner);
    for (let i = 0; i < 3; i++) await expect(provider.compress("sys", "user")).rejects.toThrow(message);
    expect(provider.circuitState.state).toBe(state);
  });

  it.each([
    "HTTP 500 upstream failure, see https://example.com/docs/guides/rate-limits",
    'OpenAI API error (502): {"message":"upstream returned 429 rate_limit_exceeded"}',
  ])("counts the outer HTTP failure even if the body mentions a rate limit: %s", async (message) => {
    const inner = countingProvider(async () => { throw new Error(message); });
    const provider = new ResilientProvider(inner);

    for (let i = 0; i < 3; i++) {
      await provider.compress("sys", "user").catch(() => undefined);
    }

    expect(provider.circuitState.state).toBe("open");
  });

  it("opens the breaker on quota exhaustion even though it arrives as a 429", async () => {
    // Quota exhaustion and billing failures use the same status as
    // backpressure, but they do not resolve on their own. Excusing them means
    // the breaker can never open for a provider that will stay broken.
    const inner = countingProvider(async () => {
      throw new Error(
        'API error (429): {"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
      );
    });
    const provider = new ResilientProvider(inner);

    for (let i = 0; i < 3; i++) {
      await provider.compress("sys", "user").catch(() => undefined);
    }

    expect(provider.circuitState.state).toBe("open");
  });

  it("treats an overloaded provider as backpressure", async () => {
    // Anthropic signals the same "busy, retry" condition as 529
    // overloaded_error rather than 429.
    const inner = countingProvider(async (n) => {
      if (n <= 5) throw new Error('{"type":"overloaded_error"} (529)');
      return "ok";
    });
    const provider = new ResilientProvider(inner);

    for (let i = 0; i < 5; i++) {
      await provider.compress("sys", "user").catch(() => undefined);
    }

    expect(provider.circuitState.state).toBe("closed");
  });
});

describe("ResilientProvider half-open probe", () => {
  it("passes the recovery probe to a live waiter if a deadline expires during admission", async () => {
    vi.useFakeTimers();
    try {
      const inner = countingProvider(async n => {
        if (n <= 3) throw new Error("offline");
        return "ok";
      });
      const provider = new ResilientProvider(inner, { maxConcurrent: 1 });
      for (let i = 0; i < 3; i++) await expect(provider.compress("s", "u")).rejects.toThrow("offline");
      vi.advanceTimersByTime(31_000);
      const stale = withLlmDeadline(Date.now() + 10, () => provider.compress("s", "stale"));
      const live = withLlmDeadline(Date.now() + 100, () => provider.summarize("s", "live"));
      vi.advanceTimersByTime(10);
      await expect(stale).rejects.toBeInstanceOf(OutOfTime);
      await expect(live).resolves.toBe("ok");
      expect(inner.calls).toBe(4);
      expect(provider.circuitState.state).toBe("closed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("admits exactly one simultaneous recovery probe and reopens capacity on success", async () => {
    vi.useFakeTimers();
    try {
      const inner = countingProvider(async (n) => {
        if (n <= 3) throw new Error("offline");
        return "ok";
      });
      const provider = new ResilientProvider(inner, { maxConcurrent: 2 });
      for (let i = 0; i < 3; i++) await expect(provider.compress("s", "u")).rejects.toThrow("offline");
      vi.advanceTimersByTime(31_000);
      const probe = provider.summarize("s", "probe");
      const concurrent = provider.compress("s", "other");
      await expect(concurrent).rejects.toThrow("circuit_breaker_open");
      await expect(probe).resolves.toBe("ok");
      expect(inner.calls).toBe(4);
      expect(provider.circuitState.state).toBe("closed");
      await expect(provider.compress("s", "again")).resolves.toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not get stuck in half-open when the probe is rate limited", async () => {
    let mode: "fail" | "ratelimit" = "fail";
    const inner = countingProvider(async () => {
      throw mode === "fail"
        ? new Error("upstream exploded")
        : new Error("API error (429): rate limited");
    });
    const provider = new ResilientProvider(inner);

    for (let i = 0; i < 3; i++) {
      await provider.compress("sys", "user").catch(() => undefined);
    }
    expect(provider.circuitState.state).toBe("open");

    vi.useFakeTimers();
    vi.advanceTimersByTime(31_000);
    try {
      mode = "ratelimit";
      await expect(provider.compress("sys", "user")).rejects.toThrow("429");
      expect(inner.calls).toBe(4);
      expect(provider.circuitState.state).toBe("open");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reopen on a content-filter rejection during the probe", async () => {
    // The probe rule above counts a rate-limited probe as a failure. A
    // content-filter rejection is different: the provider answered, and the
    // refusal is about the payload, so the probe must not reopen the
    // breaker. It stays half-open, and the next call decides.
    let mode: "fail" | "filtered" | "ok" = "fail";
    const inner = countingProvider(async () => {
      if (mode === "fail") throw new Error("upstream exploded");
      if (mode === "filtered") {
        throw new Error(
          'OpenAI API error (400): {"error":{"code":"content_filter",' +
            '"innererror":{"code":"ResponsibleAIPolicyViolation"}}}',
        );
      }
      return "ok";
    });
    const provider = new ResilientProvider(inner);

    for (let i = 0; i < 3; i++) {
      await provider.compress("sys", "user").catch(() => undefined);
    }
    expect(provider.circuitState.state).toBe("open");

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 31_000);
    try {
      mode = "filtered";
      await provider.compress("sys", "user").catch(() => undefined);
      expect(inner.calls).toBe(4);
      expect(provider.circuitState.state).toBe("half-open");

      mode = "ok";
      await expect(provider.compress("sys", "user")).resolves.toBe("ok");
      expect(provider.circuitState.state).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a call queued before the breaker opened, without calling the provider", async () => {
    // A call queued while the breaker was closed
    // can wait behind others that fail and open it; without the re-check it is
    // still handed to a provider already known to be down.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const inner = countingProvider(async (n) => {
      if (n === 1) {
        await gate;
        throw new Error("upstream exploded");
      }
      throw new Error("upstream exploded");
    });
    const provider = new ResilientProvider(inner, { maxConcurrent: 1 });

    // One call occupies the only slot; three more queue behind it.
    const first = provider.compress("sys", "user").catch((e) => e);
    const queued = Array.from({ length: 3 }, () =>
      provider.compress("sys", "user").catch((e: Error) => e),
    );
    release();
    const results = [await first, ...(await Promise.all(queued))];

    // Three failures open the breaker, so the last queued call must be turned
    // away at the re-check rather than reaching the provider.
    expect(provider.circuitState.state).toBe("open");
    expect(inner.calls).toBeLessThan(4);
    expect(
      results.some((r) => (r as Error).message === "circuit_breaker_open"),
    ).toBe(true);
  });
});
