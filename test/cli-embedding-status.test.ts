import { describe, it, expect } from "vitest";
import { embeddingStatusLabel } from "../src/cli/embedding-status.js";

describe("agentmemory status embeddings line", () => {
  it("shows the provider the server reports", () => {
    expect(embeddingStatusLabel("openrouter (1536 dims)")).toBe("openrouter (1536 dims)");
    expect(embeddingStatusLabel("  local (384 dims)  ")).toBe("local (384 dims)");
    expect(embeddingStatusLabel("openai")).toBe("openai");
  });

  it.each(["none", "  none  "])("reports bm25-only for an explicit %j", (value) => {
    expect(embeddingStatusLabel(value)).toBeNull();
  });

  it.each([[""], ["  \t  "], [undefined], [null], [42], [{}], ["bm25-only"]])(
    "reports unknown for a missing or malformed provider %j",
    (value) => {
      expect(embeddingStatusLabel(value)).toBeUndefined();
    },
  );
});
