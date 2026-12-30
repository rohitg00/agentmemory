import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localHybridAdapter } from "../eval/runner/adapters/local-hybrid.js";
import { runAtmAnswers } from "../eval/runner/qa/atmbench/answers.js";
import { createAtmPacker } from "../eval/runner/qa/atmbench/compact.js";
import { atmFixture, loadAtmBench } from "../eval/runner/qa/atmbench/data.js";
import { atmCalendarAdapter, createAtmHybrid } from "../eval/runner/qa/atmbench/ranking.js";
import { atmScorer, retrieveAtmBench, scoreAtmRetrieval, type RetrievalDetail } from "../eval/runner/qa/atmbench/retrieval.js";
import { prepareScorer, type Response as AtmResponse } from "../eval/runner/qa/atmbench/scorer.js";
import { createChatClient } from "../eval/runner/qa/llm.js";

const hasPython = spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status === 0;

describe("ATM-Bench calendar retrieval", () => {
  const photo = (id: string, date: string, caption = "orchid") => ({
    id, content: "ID: " + id + "\nType: image\nTimestamp: " + date + "\nCaption: " + caption,
  });

  it("keeps IDs out of lexical scores and tie breaks but returns original records", async () => {
    const rows = [photo("aaa", "", "orchid museum"), photo("zzz", "", "orchid garden")];
    const index = await atmCalendarAdapter.init(rows);
    expect(await atmCalendarAdapter.query("aaa", index, 10)).toEqual([]);
    const hits = await atmCalendarAdapter.query("orchid", index, 10);
    expect(hits[0]).toMatchObject({ sessionId: "zzz", content: rows[1].content });
    expect(hits[1].score).toBe(hits[0].score);
    await expect(atmCalendarAdapter.query("orchid", index, 0)).rejects.toThrow(/limit/);
  });

  it("uses explicit calendar dates without dropping records with missing timestamps", async () => {
    const index = await atmCalendarAdapter.init([
      photo("early", "2024-01-12"), photo("target", "2024-08-14"), photo("unknown", ""),
    ]);
    for (const date of ["August 14th, 2024", "Aug 14, 2024", "2024-08-14"]) {
      const hits = await atmCalendarAdapter.query("Which orchid did I see on " + date + "?", index, 10);
      expect(hits[0].sessionId).toBe("target");
      expect(hits).toHaveLength(3);
      expect(hits.every(hit => Number.isFinite(hit.score))).toBe(true);
    }
  });

  it("ignores invalid month names, overflowing dates and zero-score anchors", async () => {
    const index = await atmCalendarAdapter.init([photo("march", "2024-03-02"), photo("invalid", "2024-02-31")]);
    const hit = { id: "0", content: "orchid", score: 1 };
    const search = vi.spyOn(index.index, "search").mockReturnValue([hit, { ...hit, id: "1" }]);
    for (const date of ["Marvellous 13, 2024", "Market 5, 2024", "Mar 32, 2024", "2024-02-31", "February 29, 2023"]) {
      const rows = await atmCalendarAdapter.query("orchid " + date, index, 10);
      expect(rows.map(row => row.score)).toEqual([1, 1]);
    }
    const leap = await atmCalendarAdapter.query("orchid February 29, 2024", index, 10);
    expect(leap[0].score).toBeCloseTo(1 + Math.exp(-2 / 5));
    expect(leap[1].score).toBe(1);
    const september = await atmCalendarAdapter.init([photo("autumn", "2024-09-01")]);
    const [sept] = await atmCalendarAdapter.query("orchid Sept 1st, 2024", september, 10);
    const [full] = await atmCalendarAdapter.query("orchid September 1st, 2024", september, 10);
    expect(sept.score).toBe(full.score);
    search.mockReturnValue([{ ...hit, score: 0 }]);
    expect(await atmCalendarAdapter.query("orchid", index, 10)).toEqual([]);
  });

  it("uses other close dates as support and keeps the same order across cutoffs", async () => {
    const index = await atmCalendarAdapter.init([
      photo("first", "2024-01-01"), photo("second", "2024-12-15"), photo("third", "2024-12-16"),
    ]);
    const hits = await atmCalendarAdapter.query("orchid", index, 30);
    expect(hits.map(hit => hit.sessionId)).toEqual(["second", "third", "first"]);
    expect(await atmCalendarAdapter.query("orchid", index, 1)).toEqual(hits.slice(0, 1));
  });

  it("treats a requested source as a preference and ignores type labels in email bodies", async () => {
    const index = await atmCalendarAdapter.init([
      { id: "mail", content: "ID: mail\nTimestamp: \nSummary: orchid\nType: video" },
      { id: "clip", content: "ID: clip\nType: video\nTimestamp: \nCaption: orchid flower" },
      photo("photo", ""),
    ]);
    const hits = await atmCalendarAdapter.query("Find footage of my orchid", index, 10);
    expect(hits[0].sessionId).toBe("clip");
    expect(hits).toHaveLength(3);
    expect((await atmCalendarAdapter.query("Find a photograph of my orchid", index, 1))[0].sessionId).toBe("photo");
  });
});

describe("ATM-Bench hybrid retrieval", () => {
  const image = (id: string, date: string, caption: string) => ({
    id, content: "ID: " + id + "\nType: image\nTimestamp: " + date + "\nCaption: " + caption,
  });
  const unit = (index: number) => {
    const vector = new Float32Array(384);
    vector[index] = 1;
    return vector;
  };

  it("recovers a paraphrase without lexical matches and keeps IDs out of both rankings", async () => {
    const encode = vi.fn(async (texts: string[]) => texts.map(t => unit(/bicycle|two wheels/.test(t) ? 1 : 0)));
    const adapter = createAtmHybrid(encode);
    const rows = [image("bicycle", "", "garden"), image("zzz", "", "two wheels")];
    const state = await adapter.init(rows);
    expect(encode.mock.calls[0][0]).toEqual(["image\n\ngarden", "image\n\ntwo wheels"]);
    const result = await adapter.query("bicycle", state, 2);
    expect(result[0]).toMatchObject({ sessionId: "zzz", content: rows[1].content });
    expect(new Set(result.map(r => r.sessionId)).size).toBe(2);
    expect(encode).toHaveBeenCalledTimes(2);
  });

  it("combines short and full captions once, without modifying shared encoder buffers", async () => {
    const compact = unit(0), detail = unit(1);
    const encode = vi.fn(async (texts: string[]) => texts.map(t => t.includes("tram") ? detail : compact));
    const adapter = createAtmHybrid(encode);
    const rows = Array.from({ length: 35 }, (_, i) => ({
      id: String(i),
      content: "ID: hidden\nType: video\nTimestamp: \nLocation: plaza\nShort Caption: street\nCaption: tram\nOCR: \nTags: rail",
    }));
    const state = await adapter.init([...rows, { id: "mail", content: "Timestamp: \nSummary: ticket\nDetail: tram" }]);
    const inputs = encode.mock.calls.flatMap(([texts]) => texts);
    expect(inputs).toHaveLength(71);
    expect(inputs).toContain("video\nplaza\nstreet\nrail");
    expect(inputs).toContain("ticket");
    expect(inputs.join(" ")).not.toContain("hidden");
    expect(state.vectors.size).toBe(36);
    const v = state.vectors.get("34")!.embedding;
    expect(v[0] / v[1]).toBeCloseTo(1.5);
    expect(state.vectors.get("35")!.embedding).toEqual(unit(0));
    expect(compact).toEqual(unit(0));
    expect(detail).toEqual(unit(1));
  });

  it("combines only immediate neighbors across offsets and ignores missing or invalid times", async () => {
    const adapter = createAtmHybrid(async texts => texts.map(t => unit(t.includes("harbor") ? 0 : 1)));
    const state = await adapter.init([
      image("far", "1970-01-01T08:00:00Z", "mountain"),
      image("near", "1970-01-01 05:00:00+01:00", "sunset"),
      { id: "start", content: "Timestamp: 1970-01-01 00:00:00\nSummary: harbor" },
      image("missing", "1970-01-01", "snow"),
      image("invalid", "1969-12-31 24:00:00", "boat"),
      image("impossible", "1969-12-32 00:00:00", "garden"),
    ]);
    const at = (i: number) => state.vectors.get(String(i))!.embedding;
    expect(at(1)[0]).toBeGreaterThan(0);
    expect(at(2)).toEqual(unit(0));
    for (const i of [0, 3, 4, 5]) expect(at(i)).toEqual(unit(1));
  });

  it("boosts unambiguous periods and simplifies only the dense question", async () => {
    const encode = vi.fn(async (texts: string[]) => texts.map(() => unit(0)));
    const adapter = createAtmHybrid(encode);
    const state = await adapter.init([
      image("old", "2019-01-31", "garden"),
      image("recent", "2022-05-29", "garden"),
    ]);
    const lexical = vi.spyOn(state.index, "search").mockReturnValue([]);
    const top = async (q: string) => (await adapter.query(q, state, 1))[0].sessionId;
    const q = "Could you help me find the garden in May?";
    expect(await top(q)).toBe("recent");
    expect(lexical).toHaveBeenCalledWith(q, expect.any(Number));
    expect(encode).toHaveBeenLastCalledWith(["the garden in May?"]);
    expect(await top("garden in 2022")).toBe("recent");
    expect(await top("May I see the garden?")).toBe("old");
    expect(await top("garden in January or May, 2019 or 2022")).toBe("old");
    expect(await top("garden on 2022-02-30")).toBe("old");
    await top("How do I remember seeing Expo2022?");
    expect(encode).toHaveBeenLastCalledWith(["How do I remember seeing Expo 2022?"]);
  });

  it("reranks only the first ten records and returns the same first hit for every requested depth", async () => {
    const rows = Array.from({ length: 13 }, (_, i) =>
      image("source-" + i, "2025-04-03", "Sunset by ferry terminal " + i + "\nOCR: Harbor\nTags: water"));
    const encode = async (texts: string[]) => texts.map(() => unit(0));
    const pairs = vi.fn(async (query: string, passages: string[], limit: number) => {
      expect(query).toBe("the ferry");
      expect(limit).toBe(192);
      expect(passages).toHaveLength(10);
      for (const passage of passages) {
        expect(passage).toContain("Harbor");
        expect(passage).toContain("Sunset");
        expect(passage).not.toContain("source-");
      }
      return passages.map((_, i) => i === 3 ? 10 : i);
    });
    const q = "Please find the ferry";
    const plain = createAtmHybrid(encode);
    const adapter = createAtmHybrid(encode, pairs);
    const state = await adapter.init(rows);
    const base = await plain.query(q, state, 13);
    expect(pairs).not.toHaveBeenCalled();
    const reranked = await adapter.query(q, state, 13);
    const ids = reranked.map(r => r.sessionId);
    expect(ids[0]).toEqual(base[3].sessionId);
    expect(ids.slice(10)).toEqual(base.slice(10).map(r => r.sessionId));
    expect(new Set(ids)).toEqual(new Set(rows.map(r => r.id)));
    expect(reranked.every((row, i) => i === 0 || row.score <= reranked[i - 1].score)).toBe(true);
    expect(await adapter.query(q, state, 1)).toEqual(reranked.slice(0, 1));
    expect(await adapter.query(q, await adapter.init([rows[0]]), 10)).toHaveLength(1);
    expect(pairs).toHaveBeenCalledTimes(2);
    for (const invalid of [[], Array(10).fill(NaN)]) {
      pairs.mockResolvedValueOnce(invalid);
      await expect(adapter.query(q, state, 10)).rejects.toThrow(/pair scores/);
    }
  });

  it("uses distinctive terms once per record when common words match the whole page", async () => {
    const adapter = createAtmHybrid(
      async texts => texts.map(() => unit(0)),
      async (_, records) => records.map(text => text.includes("museum") ? 0 : 1),
    );
    const state = await adapter.init([
      image("a", "", "harbor ferry"),
      image("b", "", "harbor ferry"),
      image("c", "", "harbor ferry"),
      image("d", "", "harbor museum museum"),
    ]);
    const hits = await adapter.query("harbor ferry museum", state, 4);
    expect(hits[0].sessionId).toBe("d");
    expect(await adapter.query("harbor ferry museum unknown", state, 4)).toEqual(hits);
    const broad = await adapter.query("harbor", state, 4);
    expect(broad).toHaveLength(4);
    expect(broad.every(hit => Number.isFinite(hit.score))).toBe(true);
  });

  it("matches capitalized topics to lower-case evidence when merging competing ranks", async () => {
    const encode = async (texts: string[]) => texts.map(() => unit(0));
    const adapter = createAtmHybrid(encode, async (_, records) => records.map((_, i) => i));
    const state = await adapter.init([image("a", "", "open garden"), image("b", "", "cycling route")]);
    const lower = await adapter.query("cycling", state, 2);
    expect(lower[0].sessionId).toBe("b");
    expect(await adapter.query("Cycling", state, 2)).toEqual(lower);
  });

  it("uses dates to resolve semantic ties and returns each original record at most once", async () => {
    const adapter = createAtmHybrid(async texts => texts.map(() => unit(0)));
    const rows = [image("old", "2023-07-05", "otter"), image("recent", "2025-10-08", "otter")];
    const state = await adapter.init(rows);
    const matches = await adapter.query("otter on Oct 8, 2025", state, 10);
    expect(matches.map(row => row.sessionId)).toEqual(["recent", "old"]);
    expect(matches.every(row => Number.isFinite(row.score))).toBe(true);
    expect((await adapter.query("swimming on 2023-07-05", state, 1))[0].sessionId).toBe("old");
    expect((await adapter.query("swimming on 2025-10-08", state, 1))[0].sessionId).toBe("recent");
  });

  it("skips empty queries and archives, validates dimensions and rejects invalid limits before inference", async () => {
    const encode = vi.fn(async (texts: string[]) => texts.map(() => unit(1)));
    const adapter = createAtmHybrid(encode);
    expect(await adapter.query("test", await adapter.init([]), 1)).toEqual([]);
    const state = await adapter.init([image("x", "", "garden")]);
    expect(await adapter.query(" ", state, 1)).toEqual([]);
    await expect(adapter.query("test", state, 0)).rejects.toThrow(/limit/);
    expect(encode).toHaveBeenCalledTimes(1);
    encode.mockResolvedValueOnce([new Float32Array(2)]);
    await expect(adapter.query("test", state, 1)).rejects.toThrow(/embeddings/);
  });
});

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

  it.skipIf(!hasPython)("scores a full-sized multilingual batch across overlapping categories", () => {
    const rows = Array.from({ length: 1_200 }, (_, i): RetrievalDetail => ({
      question_id: String(i), question_type: i % 3 ? "list_recall" : "open_end",
      evidence_modality: i % 2 ? "email" : "video",
      gt_evidence_ids: ["写真" + i],
      retrieval_ids: Array.from({ length: 10 }, (_, j) => "写真" + (i + (i % 2) + j)),
    }));
    const { overall, categories } = scoreAtmRetrieval(rows);
    expect(overall.official).toMatchObject({ count: 1_200, metrics: { "recall@10": 0.5 } });
    expect(categories["qtype:open_end"].official.count).toBe(400);
    expect(categories["source:media"]["any-evidence-hit@10"]).toBe(1);
    expect(categories["modality:email"].official.metrics["recall@10"]).toBe(0);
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

const directories: string[] = [];
function directory() {
  const out = mkdtempSync(join(tmpdir(), "atm-qa-"));
  directories.push(out);
  return out;
}
afterEach(() => directories.splice(0).forEach(path => rmSync(path, { force: true, recursive: true })));

function fixture() {
  const { sessions, questions } = atmFixture();
  const answers = new Map([["q1", "private reference"], ["q2", "email1, video"], ["q3", "42"]]);
  const adapter = {
    name: "fixture", init: vi.fn(async () => null),
    query: vi.fn(async () => [{ sessionId: "email1", score: 1, content: "not in corpus" }]),
  };
  const evaluate = vi.fn(async ([open, list, number]: AtmResponse[]) => [
    [open.question, open.answer, open.prediction].join("|"),
    list.prediction === "email1" ? 0.5 : 0, Number(number.prediction === number.answer),
  ]);
  return { sessions, questions, answers, adapter, evaluate, out: directory(), concurrency: 2 };
}

function transport(judgement = '{"accuracy":true}') {
  const prompts: string[] = [];
  const hashes: string[] = [];
  const client = createChatClient({
    baseUrl: "http://127.0.0.1:8888/v1", apiKey: "mock",
    fetchImpl: async (_input, init) => {
      hashes.push(createHash("sha256").update(String(init?.body)).digest("hex"));
      const { messages, model } = JSON.parse(String(init?.body));
      const prompt = messages[0].content;
      prompts.push(prompt);
      const text = model === "gpt-5-mini" ? judgement : prompt.endsWith("kayaking") ? "email1" : "42";
      return Response.json({ model, choices: [{ message: { content: text }, finish_reason: "stop" }] });
    },
  });
  return { prompts, hashes, mode: { kind: "live" as const, clients: { reader: client, judge: client } } };
}

describe("ATM-Bench mixed answers", () => {
  it("keeps the leading record intact while reserving excerpts for later matches", () => {
    const lead = "ID: lead\nTimestamp: 2024-06-03\nSummary: Parade\nDetail: " + "parade ".repeat(50) + "vendor bill £24";
    const corpus = new Map([["lead", lead]]);
    for (let i = 0; i < 7; i++) {
      corpus.set("x" + i, "ID: x" + i + "\nTimestamp: 2024-06-02\nSummary: garden\nDetail: " + "garden ".repeat(70));
    }
    const pack = createAtmPacker(corpus, text => text.length);
    const question = "Where was the parade?";
    const budget = pack(question, []).tokens + 1440;
    const ids = [...corpus.keys()];
    const result = pack(question, ids, budget);
    expect(result.tokens).toBeLessThanOrEqual(budget);
    expect(result.packing).toEqual({ budget, packedIds: ids, fullIds: ["lead"], excerptedIds: ids.slice(1), droppedIds: [] });
    expect(result.prompt).toContain(lead);
    expect(result.prompt).toContain("ID: x6\nTimestamp: 2024-06-02\nSummary: garden");
  });

  it("retains a media location and matching OCR when a repetitive caption fills the budget", () => {
    const location = "Location: 16 Grove Road, across from the Garden Centre, Elm Bay";
    const picture = "ID: picture\nType: image\nTimestamp: 2024-05-17\n" + location +
      "\nShort Caption: Waterfront display\nCaption: " + "train station ".repeat(60) + "\nOCR: train station platform 10";
    const pack = createAtmPacker(new Map([["picture", picture]]));
    const question = "When did I visit the train station?";
    const budget = pack(question, []).tokens + 85;
    const result = pack(question, ["picture"], budget);
    expect(result.tokens).toBeLessThanOrEqual(budget);
    expect(result.packing.excerptedIds).toEqual(["picture"]);
    expect(result.prompt).toContain("Timestamp: 2024-05-17\n" + location);
    expect(result.prompt).toContain("OCR: train station platform 10");
  });

  it("keeps short records verbatim and excerpts long OCR and email fields without losing IDs and dates", () => {
    const long = "unrelated ".repeat(6000);
    const small = "ID: note\nTimestamp: 2024-05-10\nSummary: Pickup\nDetail: Upstairs";
    const pack = createAtmPacker(new Map([
      ["mail", "ID: mail\nTimestamp: 2024-05-11\nSummary: Train\nDetail: " + long + "station deposit £32"],
      ["image", "ID: image\nType: image\nTimestamp: 2024-05-12\nCaption: " + long + "\nOCR: station sign platform B"],
      ["note", small],
    ]));
    const ids = ["mail", "image", "note"];
    const result = pack("Where was the station deposit?", ids);
    expect(result.tokens).toBe(countTokens(result.prompt));
    expect(result.tokens).toBeLessThanOrEqual(5267);
    expect(result.packing).toEqual({ budget: 5267, packedIds: ids, fullIds: ["note"], excerptedIds: ["mail", "image"], droppedIds: [] });
    expect(result.prompt).toContain("ID: mail\nTimestamp: 2024-05-11");
    expect(result.prompt).toContain("station deposit £32");
    expect(result.prompt).toContain("ID: image\nType: image\nTimestamp: 2024-05-12");
    expect(result.prompt).toContain("OCR: station sign platform B");
    expect(result.prompt).toContain(small);
    expect(pack("Where was the station deposit?", ids)).toEqual(result);
    expect(() => pack(long, ids)).toThrow("exceed the prompt budget");
  });

  it("recounts the joined prompt and reports records removed by a non-additive boundary", () => {
    const corpus = new Map([["a", "ID: a\nSummary: alpha"], ["b", "ID: b\nSummary: beta"]]);
    const budget = createAtmPacker(corpus, text => text.length)("Q", ["a", "b"]).tokens;
    const count = (text: string) => text.length + (text.includes("alpha\n\nID: b") ? 3 : 0);
    const result = createAtmPacker(corpus, count)("Q", ["a", "b"], budget);
    expect(result.tokens).toBe(count(result.prompt));
    expect(result.tokens).toBeLessThanOrEqual(budget);
    expect(result.packing).toMatchObject({ packedIds: ["a"], fullIds: ["a"], droppedIds: ["b"] });
  });

  it("counts the complete concise prompt, including the response instructions, before allocating evidence", () => {
    const corpus = new Map([["guide", "ID: guide\nTimestamp: 2026-06-02\nDetail: Open at noon."]]);
    const pack = createAtmPacker(corpus, text => text.length, true);
    const q = "What time does the workshop open?";
    const header = pack(q, []);
    expect(header.prompt).toContain("Question: " + q);
    expect(header.prompt).toContain("For a clock time");
    expect(header.prompt).not.toBe(createAtmPacker(corpus)(q, []).prompt);
    expect(() => pack(q, [], header.tokens - 1)).toThrow(/budget/);
    const tight = pack(q, ["guide"], header.tokens);
    expect(tight.tokens).toBe(header.tokens);
    expect(tight.packing.droppedIds).toEqual(["guide"]);
    const result = pack(q, ["guide"]);
    expect(result.prompt).toContain("Open at noon.");
    expect(result.tokens).toBe(result.prompt.length);
  });

  it("prepares one prompt per unchanged question without grading or exposing labels to the reader", async () => {
    const input = fixture();
    const summary = await runAtmAnswers({ ...input, mode: { kind: "prepare" } });
    expect(input.adapter.init).toHaveBeenCalledWith(input.sessions);
    expect(input.adapter.query.mock.calls).toEqual(input.questions.map(item => [item.question, null, 30]));
    expect(input.evaluate).not.toHaveBeenCalled();
    expect(summary.score).toBeNull();
    expect(summary.recallAt30).toBeCloseTo(0.5);
    expect(summary.packedSourceRecall).toBe(summary.recallAt30);
    expect(summary.fullRecordRecall).toBe(summary.recallAt30);
    expect(summary.records).toEqual({ retrieved: 3, full: 3, excerpted: 0, dropped: 0 });
    const lines = readFileSync(join(input.out, "prompts.ndjson"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).not.toMatch(/private reference|list_recall|open_end|evidenceIds|not in corpus/);
      expect(JSON.parse(line).prompt).toContain("Detail: river");
    }
  });

  it("judges open answers only and recomputes every grade from receipts without retrieval or model calls", async () => {
    const input = fixture();
    const { prompts, mode, hashes } = transport();
    const result = await runAtmAnswers({ ...input, mode });
    expect(result.score).toBeCloseTo(2.5 / 3);
    expect(result.standardModels).toBe(false);
    expect(prompts).toHaveLength(4);
    expect(prompts.slice(0, 3).join("")).not.toMatch(/private reference|list_recall|open_end|evidenceIds/);
    expect(prompts[3]).toBe("orchid|private reference|42");
    const path = join(input.out, "receipts.ndjson");
    await expect(runAtmAnswers({ ...input, concise: true, mode: { kind: "replay", path } }))
      .rejects.toThrow("Mismatched ATM-Bench reader context");
    const rows = readFileSync(path, "utf8").trim().split("\n").map(line => ({ ...JSON.parse(line), score: 0 }));
    expect(rows.map(row => row.readerRequestSha256).sort()).toEqual(hashes.slice(0, 3).sort());
    const save = () => writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n"));
    save();
    const replay = () => runAtmAnswers({ ...input, out: directory(), mode: { kind: "replay", path } });
    expect(await replay()).toMatchObject({
      score: result.score, readerRequestsSha256: result.readerRequestsSha256, sourcesSha256: result.sourcesSha256,
    });
    expect(input.adapter.init).toHaveBeenCalledTimes(1);
    expect(prompts).toHaveLength(4);
    rows[0].packing.budget++;
    save();
    await expect(replay()).rejects.toThrow("Mismatched ATM-Bench reader context");
    rows[0].packing.budget--;
    const original = rows[0].readerRequestSha256;
    rows[0].readerRequestSha256 = "untrusted";
    save();
    await expect(replay()).rejects.toThrow("Mismatched ATM-Bench reader context");
    rows[0].readerRequestSha256 = original;
    rows.find(row => row.questionId === "q1").reader.text = "modified";
    save();
    await expect(replay()).rejects.toThrow("mismatched");
    rows.pop();
    save();
    await expect(replay()).rejects.toThrow("one ATM-Bench receipt");
  });

  it("fails closed on malformed or missing judge decisions", async () => {
    await expect(runAtmAnswers({ ...fixture(), mode: transport('{"accuracy":"probably"}').mode })).rejects.toThrow("judge accuracy");
  });

  it.skipIf(!hasPython || !existsSync("eval/data/atmbench/scorer/" + atmScorer.revision + "/evaluate_qa.py"))(
    "uses pinned numeric normalization, ID Jaccard and the upstream judge prompt", async () => {
      const scorer = await prepareScorer(true);
      const results = await scorer.evaluate([
        { type: "number", question: "How much?", answer: "£799.74", prediction: "799.74 GBP" },
        { type: "number", question: "How much?", answer: "£799.74", prediction: "£799.73" },
        { type: "list_recall", question: "Which photos?", answer: "20231217_142922, 20231217_142934.", prediction: "20231217_142922" },
        { type: "list_recall", question: "Which photos?", answer: "20231217_142922 20231217_142934", prediction: "20231217_142922 20231217_142934" },
        { type: "open_end", question: "What?", answer: "Plum", prediction: "Pear" },
      ]);
      expect(results).toEqual([1, 0, 0.5, 0, expect.stringContaining("Question: What?  Ground truth: Plum  Prediction: Pear")]);
    });
});
