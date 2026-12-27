import { expect, it, vi } from "vitest";
import { getSummaryTriggerTimeoutMs } from "../src/functions/summary-state.js";

it("allows the summary budget and stops before serving requests when state is unavailable", async () => {
  vi.stubEnv("III_COMPOSE_FILE", "test");
  vi.stubEnv("AGENTMEMORY_SUMMARY_TIMEOUT_MS", "");
  vi.stubEnv("AGENTMEMORY_LLM_PROVIDER", "noop");
  const trigger = vi.fn(async ({ function_id }: { function_id: string }) => {
    if (function_id === "state::list_keys") throw new Error("state access denied");
    return null;
  });
  const registerFunction = vi.fn();
  const registerWorker = vi.fn((_url, _options) => ({ trigger, registerFunction }));
  vi.doMock("iii-sdk", async importOriginal => ({
    ...await importOriginal<typeof import("iii-sdk")>(), registerWorker,
  }));
  vi.doMock("../src/providers/index.js", async importOriginal => ({
    ...await importOriginal<typeof import("../src/providers/index.js")>(),
    createEmbeddingProvider: async () => null,
    createImageEmbeddingProvider: () => null,
  }));
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const previous = new Set(process.listeners("unhandledRejection"));
  try {
    await import("../src/index.js");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(errors.mock.calls.flat().join(" ")).toContain("state access denied");
    const [, options] = registerWorker.mock.calls[0];
    expect(options.invocationTimeoutMs).toBeGreaterThanOrEqual(getSummaryTriggerTimeoutMs());
    expect(options.telemetry.project_name).toBe("agentmemory");
    expect(registerFunction).not.toHaveBeenCalled();
    expect(trigger.mock.calls.map(([call]) => call.function_id).sort()).toEqual([
      "state::get", "state::list", "state::list_keys",
    ]);
  } finally {
    for (const handler of process.listeners("unhandledRejection")) {
      if (!previous.has(handler)) process.off("unhandledRejection", handler);
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});
