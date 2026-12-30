import { describe, it, expect, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerMcpEndpoints } from "../src/mcp/server.js";

async function callTimeline(args: Record<string, unknown>) {
  const functions = new Map<string, Function>();
  const trigger = vi.fn(async () => ({ entries: [] }));
  const sdk = {
    registerFunction: (id: string, handler: Function) => {
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger,
  };
  registerMcpEndpoints(sdk as never, {} as never);
  await functions.get("mcp::tools::call")!({
    headers: {},
    body: {
      name: "memory_timeline",
      arguments: { anchor: "2026-01-01", ...args },
    },
  });
  return trigger;
}

describe("memory_timeline window", () => {
  it.each([
    [{ before: 0 }, { before: 0, after: 5 }],
    [{ after: 0 }, { before: 5, after: 0 }],
    [{ before: 0, after: 0 }, { before: 0, after: 0 }],
    [{}, { before: 5, after: 5 }],
    [{ before: null, after: null }, { before: 5, after: 5 }],
    [{ before: 2, after: 3 }, { before: 2, after: 3 }],
  ])("forwards %j as %j", async (args, window) => {
    const trigger = await callTimeline(args);
    expect(trigger).toHaveBeenCalledWith({
      function_id: "mem::timeline",
      payload: expect.objectContaining(window),
    });
  });
});
