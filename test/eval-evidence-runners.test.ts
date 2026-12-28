import { describe, expect, it } from "vitest";
import { parseDolphinArgs } from "../eval/runner/dolphinbench.js";
import { EvidenceCorpus, retrieve, selectMode } from "../eval/runner/enterpriseragbench.js";

describe("in-process evidence benchmark runners", () => {
  it("keeps retrieval-only and smoke modes explicit", () => {
    const args = ["--adapter", "evidence"];
    expect(parseDolphinArgs([...args, "--retrieval-only"])).toMatchObject({ mode: "evidence", retrievalOnly: true });
    expect(parseDolphinArgs(["--adapter", "evidence-local", "--retrieval-only"])).toMatchObject({ mode: "evidence-local" });
    expect(() => parseDolphinArgs([...args, "--retrieval-only", "--smoke"])).toThrow("Choose either");
    expect(() => parseDolphinArgs(["--adapter", "vector"])).toThrow();
    const env = { OPENAI_API_KEY: "unused" };
    for (const mode of ["smoke", "estimate"]) {
      expect(selectMode([...args, "--" + mode], env)).toMatchObject({ mode, adapter: "evidence", key: undefined });
    }
    expect(() => selectMode(args, env)).toThrow("budget approval");
    expect(() => selectMode([...args, "--allow-paid"], env)).toThrow("in-process evidence");
  });

  it("indexes only the final canonical documents and respects the EnterpriseRAG text budget", async () => {
    const corpus = new EvidenceCorpus();
    const id = "dsid_11111111111111111111";
    const add = (content: string) => retrieve(corpus, { action: "import", documents: [{ id, title: "Dispatch", content }] });
    const search = (question: string) => retrieve(corpus, { action: "search", question });
    await add("obsolete");
    await add("kayaking " + "x".repeat(2048) + " omitted");
    await expect(search("kayaking")).rejects.toThrow("not verified");
    await expect(retrieve(corpus, { action: "verify-index", documents: 2 })).rejects.toThrow("import count");
    await expect(retrieve(corpus, { action: "verify-index", documents: 1 })).resolves.toBe(1);
    await expect(search("kayaking")).resolves.toEqual([id]);
    await expect(search("obsolete omitted")).resolves.toEqual([]);
    await expect(add("late edit")).rejects.toThrow("after verification");
    await corpus.close();
    await expect(search("kayaking")).rejects.toThrow("not verified");
  });
});
