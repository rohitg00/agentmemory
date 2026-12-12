import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { localHybridAdapter } from "../eval/runner/adapters/local-hybrid.js";
import { atmFixture, loadAtmBench } from "../eval/runner/qa/atmbench/data.js";
import { retrieveAtmBench, scoreAtmRetrieval, type RetrievalDetail } from "../eval/runner/qa/atmbench/retrieval.js";

const hasPython = spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status === 0;

describe("ATM-Bench retrieval", () => {
  it("retrieves semantic evidence without a BM25 overlap using local hybrid ranking", async () => {
    const { sessions, questions } = atmFixture();
    const adapter = localHybridAdapter(true, {
      name: "fixture",
      dimensions: 2,
      async embed() { return Float32Array.of(1, 0); },
      async embedBatch(texts) {
        return texts.map((text) => text.includes("Caption: orchid") ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
      },
    });
    const query = { ...questions[0], question: "purple bloom", evidenceIds: ["photo"] };
    const [bm25] = await retrieveAtmBench(sessions, [query]);
    const [hybrid] = await retrieveAtmBench(sessions, [query], adapter);
    expect(bm25.retrieval_ids).not.toContain("photo");
    expect(hybrid.retrieval_ids[0]).toBe("photo");
  });

  it("indexes each released item shape once under its upstream ID", async () => {
    const { sessions, questions } = atmFixture();
    expect(sessions.map((s) => s.id)).toEqual(["email1", "photo", "video"]);
    expect(sessions[0].content).toContain("Summary: kayaking\nDetail: river");
    expect(sessions[1].content).toContain("Type: image\nTimestamp: ");
    expect(sessions[2].content).toContain("Caption: parrot\nOCR: ");
    const details = await retrieveAtmBench(sessions, questions);
    expect(details.map((row) => row.retrieval_ids)).toEqual([["photo"], ["email1"], []]);
    expect(details[1]).toMatchObject({ gt_evidence_ids: ["email1", "video"], evidence_modality: "mixed" });
  });

  it("rejects evidence IDs outside the release corpus", () => {
    const media = { timestamp: "", location_name: "", short_caption: "", caption: "", ocr_text: "", tags: [] };
    expect(() => loadAtmBench(
      [{ id: "q", question: "Where?", qtype: "open_end", evidence_ids: ["photo.jpg"] }],
      [{ id: "email1", timestamp: "", short_summary: "", detail: "" }],
      [{ ...media, image_path: "image/photo.jpg" }], [{ ...media, video_path: "video/video.mp4" }],
    )).toThrow("Invalid or missing ATM-Bench evidence for question q");
  });

  it.skipIf(!hasPython)("counts photo-and-video questions in the media-only score, not as mixed email and media", async () => {
    const media = { timestamp: "", location_name: "", short_caption: "", caption: "orchid", ocr_text: "", tags: [] };
    const { sessions, questions } = loadAtmBench(
      [
        { id: "q1", question: "orchid", qtype: "list_recall", evidence_ids: ["photo", "video"] },
        { id: "q2", question: "orchid", qtype: "list_recall", evidence_ids: ["photo", "email1"] },
        { id: "q3", question: "orchid", qtype: "open_end", evidence_ids: ["photo"] },
      ],
      [{ id: "email1", timestamp: "", short_summary: "", detail: "" }],
      [{ ...media, image_path: "image/photo.jpg" }], [{ ...media, video_path: "video/video.mp4" }],
    );
    expect(questions.map((question) => question.modality)).toEqual(["media", "mixed", "image"]);
    const { categories } = scoreAtmRetrieval(await retrieveAtmBench(sessions, questions));
    expect(categories["source:media"]).toMatchObject({ official: { count: 2, metrics: { "recall@10": 1 } } });
    expect(categories["source:mixed"]).toMatchObject({ official: { count: 1, metrics: { "recall@10": 0.5 } } });
  });

  it.skipIf(!hasPython)("uses the pinned scorer and distinguishes partial recall from any-evidence hit rate", async () => {
    const { sessions, questions } = atmFixture();
    const summary = scoreAtmRetrieval(await retrieveAtmBench(sessions, questions));
    expect(summary.overall.official).toMatchObject({ count: 3, metrics: { "recall@10": 0.5 } });
    expect(summary.overall["any-evidence-hit@10"]).toBeCloseTo(2 / 3);
    expect(summary.categories["qtype:list_recall"]).toMatchObject({
      official: { count: 1, metrics: { "recall@10": 0.5 } }, "any-evidence-hit@10": 1,
    });
  });

  it.skipIf(!hasPython)("deduplicates gold IDs and excludes an evidence item at rank eleven", () => {
    const row: RetrievalDetail = {
      question_id: "q", question_type: "open_end", evidence_modality: "image",
      gt_evidence_ids: ["first", "first", "eleventh"],
      retrieval_ids: ["first", ...Array.from({ length: 9 }, (_, i) => "decoy" + i), "eleventh"],
    };
    expect(scoreAtmRetrieval([row]).overall.official.metrics["recall@10"]).toBe(0.5);
  });
});
