import { describe, expect, it, vi } from "vitest";
import { retrieve, selectMode } from "../eval/runner/enterpriseragbench.js";
import type { Sandbox } from "../eval/runner/sandbox.js";

const first = "dsid_11111111111111111111111111111111";
const second = "dsid_22222222222222222222222222222222";

describe("EnterpriseRAG-Bench runner", () => {
  it("does not use ambient credentials in keyless modes or authorize paid runs implicitly", () => {
    const env = { OPENAI_API_KEY: "not-a-real-key" };
    expect(selectMode(["--smoke"], env)).toMatchObject({ mode: "smoke", key: undefined });
    expect(selectMode(["--estimate"], env)).toMatchObject({ mode: "estimate", key: undefined });
    expect(selectMode(["--retrieval-only", "--adapter", "evidence"], env))
      .toMatchObject({ mode: "retrieval", adapter: "evidence", key: undefined });
    for (const other of ["--smoke", "--estimate", "--allow-paid"]) {
      expect(() => selectMode(["--retrieval-only", other], env)).toThrow("Choose only one");
    }
    expect(() => selectMode(["--retrieval-only", "--reader-cache", "answers.ndjson"], env)).toThrow("only available for full");
    expect(() => selectMode([], env)).toThrow("budget approval");
    expect(() => selectMode(["--allow-paid"], {})).toThrow("budget approval");
    expect(() => selectMode(["--smoke", "--allow-paid"], env)).toThrow("Choose only one");
    expect(() => selectMode(["--estimate", "--reader-cache", "answers.ndjson"], env)).toThrow("only available for full");
    expect(selectMode(["--allow-paid"], env)).toMatchObject({ mode: "full", key: env.OPENAI_API_KEY });
    expect(selectMode(["--allow-paid", "--reader-cache", "reader-responses.ndjson"], env))
      .toMatchObject({ readerCache: "reader-responses.ndjson" });
  });

  it("bulk-imports distinct canonical IDs and keeps retrieval order when translating hits", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ memories: 2 })
      .mockResolvedValueOnce({ results: [second, second, first].map((id) => ({ obsId: "mem_" + id })) });
    const sandbox: Sandbox = { request, close: vi.fn() };
    const docs = [first, second].map((id) => ({ id, title: "Title", content: "😀".repeat(2050) }));
    await expect(retrieve(sandbox, { action: "import", documents: docs })).resolves.toBe(2);
    expect(request).toHaveBeenNthCalledWith(1, "/import", expect.objectContaining({
      exportData: expect.objectContaining({
        memories: docs.map(({ id }) => expect.objectContaining({ id: "mem_" + id, content: "😀".repeat(2048) })),
      }),
    }));
    await expect(retrieve(sandbox, { action: "search", question: "question" })).resolves.toEqual([second, first]);
    expect(request).toHaveBeenNthCalledWith(2, "/search", expect.objectContaining({
      query: "question", format: "compact", targetLayer: "memory", limit: 12,
    }));
  });

  it("fails on incomplete imports and on invalid returned IDs", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ memories: 0 })
      .mockResolvedValueOnce({ results: [{ obsId: "other-project" }] });
    const sandbox: Sandbox = { request, close: vi.fn() };
    await expect(retrieve(sandbox, { action: "import", documents: [{ id: first, title: "", content: "content" }] }))
      .rejects.toThrow("fewer documents");
    await expect(retrieve(sandbox, { action: "search", question: "question" })).rejects.toThrow("invalid EnterpriseRAG-Bench ID");
  });

  it("checks searchable memory coverage independently of stored import counts", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ index: { memoriesIndexed: 1, bm25Incomplete: false } })
      .mockResolvedValueOnce({ index: { memoriesIndexed: 2, bm25Incomplete: true } })
      .mockResolvedValueOnce({ index: { memoriesIndexed: 2, bm25Incomplete: false } });
    const sandbox: Sandbox = { request, close: vi.fn() };
    const check = { action: "verify-index", documents: 2 } as const;
    await expect(retrieve(sandbox, check)).rejects.toThrow("1 of 2 memories");
    await expect(retrieve(sandbox, check)).rejects.toThrow("index is incomplete");
    await expect(retrieve(sandbox, check)).resolves.toBe(2);
    expect(request).toHaveBeenCalledWith("/status");
  });
});
