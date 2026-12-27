import { describe, expect, it, vi } from "vitest";
import { importTimeoutMs } from "../src/cli/import-timeout.js";

describe("import-jsonl client timeout", () => {
  it.each([
    [undefined, 120_000], ["", 120_000], ["  ", 120_000],
    ["1", 1], [" 300000 ", 300_000], ["00150", 150], ["2147483647", 2_147_483_647],
  ] as const)("uses the default or a whole millisecond value for %j", (input, expected) => {
    const warn = vi.fn();
    expect(importTimeoutMs(input, warn)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["0", "-10", "300_000", "300ms", "1.5", "1e4", "0xFF", "2147483648", "9".repeat(400), "200\nprivate"])(
    "warns and falls back for %j without echoing the input",
    (input) => {
      const warn = vi.fn();
      expect(importTimeoutMs(input, warn)).toBe(120_000);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("AGENTMEMORY_IMPORT_TIMEOUT_MS"));
      expect(warn.mock.calls[0][0]).not.toContain("private");
    },
  );
});
