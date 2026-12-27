import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { runQaCommand } from "../eval/runner/qa/command.js";
import { runQa } from "../eval/runner/qa/pipeline.js";

vi.mock("../eval/runner/qa/command.js", () => ({ runQaCommand: vi.fn(async () => []), commandText: vi.fn() }));
vi.mock("../eval/runner/qa/pipeline.js", () => ({ runQa: vi.fn(async () => []) }));
vi.mock("../eval/runner/qa/personamem/data.js", () => ({
  isSplit: () => true,
  CHUNK_MESSAGES: 1,
  preparePersonaMem: async () => ({ items: [], dataset: {} }),
}));

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

it("rejects billable adapters before starting a keyless smoke run", async () => {
  process.argv = [process.execPath, "qa-smoke", "--adapter", "vector"];
  await expect(import("../eval/runner/qa-smoke.js")).rejects.toThrow(/adapter/i);
  expect(runQaCommand).not.toHaveBeenCalled();
});

it("runs every default smoke benchmark with mock models", async () => {
  process.argv = [process.execPath, "qa-smoke"];
  await import("../eval/runner/qa-smoke.js");
  expect(runQaCommand).toHaveBeenCalled();
  for (const [, args] of vi.mocked(runQaCommand).mock.calls) {
    expect(args).toContain("--mock");
    expect(args).not.toContain("vector");
  }
});

it("runs locally scored PersonaMem with only reader credentials", async () => {
  process.argv = [process.execPath, "personamem", "--adapter", "evidence", "--offline"];
  vi.stubEnv("npm_lifecycle_event", undefined);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  vi.stubEnv("READER_BASE_URL", "https://reader.example.test/v1");
  vi.stubEnv("READER_API_KEY", randomUUID());
  await import("../eval/runner/personamem.js");
  expect(runQa).toHaveBeenCalledWith(expect.objectContaining({
    client: expect.objectContaining({ endpoint: "https://reader.example.test/v1" }),
    mock: false,
  }));
});
