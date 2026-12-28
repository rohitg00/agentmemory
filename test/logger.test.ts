import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootLog, bootWarn, isBootVerbose, logger, setBootVerbose } from "../src/logger.js";
import { createStdioTransport } from "../src/mcp/transport.js";

describe("logger output streams", () => {
  const timestamp = "2026-12-01T12:34:56.789Z";
  const bootVerbose = isBootVerbose();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(timestamp));
  });

  afterEach(() => {
    setBootVerbose(bootVerbose);
    vi.useRealTimers();
    delete process.env["AGENTMEMORY_MCP_STDIO__"];
    vi.restoreAllMocks();
  });

  it("writes info and warning messages to stdout and errors to stderr", () => {
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    logger.info("captured", { id: "memory-1" });
    logger.warn("retrying");
    logger.error("failed");

    expect(stdoutWrite.mock.calls.map(([line]) => line)).toEqual([
      `${timestamp} [agentmemory] info captured {"id":"memory-1"}\n`,
      `${timestamp} [agentmemory] warn retrying\n`,
    ]);
    expect(stderrWrite.mock.calls.map(([line]) => line)).toEqual([
      `${timestamp} [agentmemory] error failed\n`,
    ]);
  });

  it("timestamps boot messages and preserves timestamps when fields cannot be serialized", () => {
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    setBootVerbose(true);
    bootLog("starting");
    bootWarn("offline");
    logger.info("fallback", { value: 1n });

    expect(stderrWrite).toHaveBeenNthCalledWith(1, `${timestamp} [agentmemory] starting\n`);
    expect(stderrWrite).toHaveBeenNthCalledWith(2, `${timestamp} [agentmemory] warn offline\n`);
    expect(stdoutWrite).toHaveBeenCalledWith(`${timestamp} [agentmemory] info fallback\n`);
  });

  it("keeps routine logs off stdout while MCP stdio is active", () => {
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const firstTransport = createStdioTransport(async () => ({}));
    const secondTransport = createStdioTransport(async () => ({}));
    firstTransport.start();
    secondTransport.start();

    logger.info("request handled");
    logger.warn("request retried");
    firstTransport.stop();
    logger.warn("second transport active");
    secondTransport.stop();
    logger.info("worker log");

    expect(stdoutWrite).toHaveBeenCalledTimes(1);
    expect(stdoutWrite).toHaveBeenCalledWith(`${timestamp} [agentmemory] info worker log\n`);
    expect(stderrWrite).toHaveBeenNthCalledWith(1, `${timestamp} [agentmemory] info request handled\n`);
    expect(stderrWrite).toHaveBeenNthCalledWith(2, `${timestamp} [agentmemory] warn request retried\n`);
    expect(stderrWrite).toHaveBeenNthCalledWith(3, `${timestamp} [agentmemory] warn second transport active\n`);
  });
});
