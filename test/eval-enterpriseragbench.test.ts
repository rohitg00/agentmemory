import { describe, expect, it, vi } from "vitest";
import { rankWindows } from "../eval/runner/adapters/evidence-windows.js";
import { EvidenceCorpus, retrieve, selectMode } from "../eval/runner/enterpriseragbench.js";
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

  it("offers window scoring explicitly and never forwards credentials to it", () => {
    const env = { OPENAI_API_KEY: "unused" };
    const args = ["--adapter", "evidence-window"];
    expect(selectMode([...args, "--retrieval-only"], env))
      .toMatchObject({ mode: "retrieval", adapter: "evidence-window", key: undefined });
    expect(() => selectMode([...args, "--allow-paid"], env)).toThrow("server adapter");
  });

  it("can promote a compact passage from outside the requested page without changing the default", async () => {
    const filler = " neutral".repeat(32);
    const sessions = Array.from({ length: 14 }, (_, i) => ({
      id: String(i),
      content: i === 13 ? "zebra habitat" + filler : "habitat" + filler + " zebra",
    }));
    const standard = new EvidenceCorpus();
    const windows = new EvidenceCorpus(true);
    for (const corpus of [standard, windows]) {
      await corpus.add(sessions);
      await corpus.verify(sessions.length);
    }
    const query = { action: "search" as const, question: "zebra habitat" };
    expect(await retrieve(standard, query)).toEqual(sessions.slice(0, 12).map(s => s.id));
    expect(await retrieve(windows, query)).toEqual(["13", ...sessions.slice(0, 11).map(s => s.id)]);
    expect(await windows.query("zebra", 1)).toEqual(await standard.query("zebra", 1));
    await Promise.all([standard.close(), windows.close()]);
  });

  it("counts whole words and distinct pairs, keeping stable ties without reusing evidence across hits", () => {
    const rank = (question: string, text: string[]) => rankWindows(question, text.map((content, i) =>
      ({ sessionId: String(i), score: 1, content }))).map(hit => hit.sessionId);
    expect(rank("green comet", ["greené comet", "green cometary", "green_comet", "GREEN COMET green comet"]))
      .toEqual(["2", "3", "0", "1"]);
    expect(rank("café crème", ["crème café", "cafe\u0301 cre\u0300me"])).toEqual(["1", "0"]);
    expect(rank("x".repeat(200) + " comet", ["x", "comet"])).toEqual(["0", "1"]);
    expect(rank("green comet", ["green", "comet", "neutral", "comet green"])).toEqual(["3", "0", "1", "2"]);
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
