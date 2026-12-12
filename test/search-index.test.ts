import { describe, it, expect, beforeEach } from "vitest";
import { SearchIndex } from "../src/state/search-index.js";
import { segmentCjk } from "../src/state/cjk-segmenter.js";
import type { CompressedObservation } from "../src/types.js";

function makeObs(
  overrides: Partial<CompressedObservation> = {},
): CompressedObservation {
  return {
    id: "obs_1",
    sessionId: "ses_1",
    timestamp: new Date().toISOString(),
    type: "file_edit",
    title: "Edit auth middleware",
    subtitle: "JWT validation",
    facts: ["Added token check"],
    narrative: "Modified the auth middleware to validate JWT tokens",
    concepts: ["authentication", "jwt"],
    files: ["src/middleware/auth.ts"],
    importance: 7,
    ...overrides,
  };
}

describe("SearchIndex", () => {
  let index: SearchIndex;

  beforeEach(() => {
    index = new SearchIndex();
  });

  it("counts memory and lesson documents apart from observations", () => {
    index.add(makeObs({ id: "obs_1" }));
    index.add(makeObs({ id: "mem_1", sessionId: "memory" }), "memory");
    index.add(makeObs({ id: "mem_2", sessionId: "ses_1" }), "memory");
    index.add(makeObs({ id: "lsn_1", sessionId: "lesson" }), "lesson");

    expect(index.documentKindCounts()).toEqual({ memories: 2, lessons: 1 });
  });

  it("starts empty", () => {
    expect(index.size).toBe(0);
  });

  it("adds and finds observations", () => {
    index.add(makeObs());
    expect(index.size).toBe(1);
    const results = index.search("auth");
    expect(results.length).toBe(1);
    expect(results[0].obsId).toBe("obs_1");
  });

  it("returns empty for no matches", () => {
    index.add(makeObs());
    expect(index.search("database")).toEqual([]);
  });

  it("scores exact matches higher than prefix matches", () => {
    index.add(
      makeObs({
        id: "obs_exact",
        title: "redis cache",
        narrative: "Set up redis caching layer",
        concepts: ["redis"],
        facts: ["Added redis"],
        files: ["src/redis.ts"],
      }),
    );
    index.add(
      makeObs({
        id: "obs_prefix",
        title: "redistool handler",
        narrative: "Set up redistool for ops",
        concepts: ["redistool"],
        facts: ["Added redistool"],
        files: ["src/redistool.ts"],
      }),
    );
    const results = index.search("redis");
    const exact = results.find((r) => r.obsId === "obs_exact");
    const prefix = results.find((r) => r.obsId === "obs_prefix");
    expect(exact).toBeDefined();
    expect(prefix).toBeDefined();
    expect(exact!.score).toBeGreaterThanOrEqual(prefix!.score);
  });

  it("keeps a rare completion below equally long literal hits in a skewed corpus", () => {
    for (let i = 0; i < 20; i++) {
      index.add(makeObs({ id: "exact" + i, narrative: "port" }));
    }
    index.add(makeObs({ id: "other", narrative: "portico" }));
    const hits = index.search("port", 21);
    expect(hits.at(-1)?.obsId).toBe("other");
    expect(hits[0].score).toBeGreaterThan(hits[20].score);
    expect(SearchIndex.deserialize(index.serialize()).search("port", 21)).toEqual(hits);
  });

  it("scores partial terms by distinct matching documents across layers", () => {
    index.add(makeObs({ id: "a", narrative: "portico portrait" }), "memory");
    index.add(makeObs({ id: "b", narrative: "portrait garden" }), "memory");
    index.add(makeObs({ id: "c", narrative: "portrait window" }));
    const hits = index.search("port");
    expect(hits).toHaveLength(3);
    expect(hits[0].score).toBeGreaterThan(0);
    expect(hits[0].score).toBeCloseTo(hits[1].score);
    expect(index.search("port", 2, "memory")).toEqual(hits.filter((h) => h.obsId !== "c"));
    index.remove("a");
    expect(index.search("port").map((hit) => hit.obsId)).toEqual(["b", "c"]);
  });

  it("respects limit", () => {
    for (let i = 0; i < 30; i++) {
      index.add(makeObs({ id: `obs_${i}`, title: `auth feature ${i}` }));
    }
    expect(index.search("auth", 5).length).toBe(5);
  });

  it("does not let multiple prefix variants outweigh an exact term", () => {
    const common = { title: "", subtitle: "", concepts: [], facts: [], files: [] };
    index.add(makeObs({ ...common, id: "exact", narrative: "redis alpha beta gamma" }));
    index.add(makeObs({ ...common, id: "prefix", narrative: "redistool redisproxy rediscache redisserver" }));
    const hits = index.search("redis");
    expect(hits.map((hit) => hit.obsId)).toEqual(["exact", "prefix"]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it("does not add prefix bonuses to a document already matching the exact term", () => {
    const common = { title: "", subtitle: "", concepts: [], facts: [], files: [] };
    index.add(makeObs({ ...common, id: "exact", narrative: "redis alpha beta gamma" }));
    index.add(makeObs({ ...common, id: "other", narrative: "redistool redisproxy rediscache redisserver" }));
    const before = index.search("redis").find((hit) => hit.obsId === "exact")!.score;
    index.add(makeObs({ ...common, id: "exact", narrative: "redis redismonitor redislogger redisclient" }));
    const after = index.search("redis").find((hit) => hit.obsId === "exact")!.score;
    expect(after).toBeCloseTo(before);
    expect(SearchIndex.deserialize(index.serialize()).search("redis")).toEqual(index.search("redis"));
  });

  it("clears the index", () => {
    index.add(makeObs());
    index.clear();
    expect(index.size).toBe(0);
    expect(index.search("auth")).toEqual([]);
  });

  // Regression coverage: deleted docs must not keep occupying result
  // slots after remove(). Without remove(), a limit-capped search can
  // return fewer live results than requested because the slot is held
  // by a doc that no longer exists in storage.
  describe("remove", () => {
    it("drops a removed doc from search results", () => {
      index.add(makeObs({ id: "obs_a", title: "jose for JWT" }));
      index.add(
        makeObs({ id: "obs_b", title: "JWT tokens expire after 30 minutes" }),
      );
      expect(index.search("jose jwt", 1)[0].obsId).toBe("obs_a");

      index.remove("obs_a");

      // With limit=1, the survivor must now surface instead of getting
      // masked by the deleted doc's slot.
      const after = index.search("jose jwt", 1);
      expect(after).toHaveLength(1);
      expect(after[0].obsId).toBe("obs_b");
      expect(index.size).toBe(1);
    });

    it("is a no-op for unknown ids", () => {
      index.add(makeObs({ id: "obs_a" }));
      expect(() => index.remove("does_not_exist")).not.toThrow();
      expect(index.size).toBe(1);
      expect(index.search("auth")).toHaveLength(1);
    });

    it("cleans up empty posting lists and the prefix cache", () => {
      // unique_concept_xyz appears only in obs_a. After removing obs_a,
      // a prefix search for "unique_" must NOT surface it from the
      // sortedTerms cache.
      index.add(
        makeObs({
          id: "obs_a",
          concepts: ["unique_concept_xyz"],
        }),
      );
      index.add(makeObs({ id: "obs_b", title: "completely different" }));
      // Prime the sortedTerms cache.
      expect(index.search("unique_")).toHaveLength(1);

      index.remove("obs_a");

      expect(index.search("unique_concept_xyz")).toEqual([]);
      expect(index.search("unique_")).toEqual([]);
    });

    it("keeps scoring consistent after add/remove/add cycles", () => {
      // totalDocLength bookkeeping desync would skew BM25 normalization
      // (docLen / avgDocLen). Round-trip add → remove → re-add and
      // confirm size + retrievability hold.
      const obs = makeObs({ id: "obs_a" });
      index.add(obs);
      expect(index.size).toBe(1);
      index.remove("obs_a");
      expect(index.size).toBe(0);
      index.add(obs);
      expect(index.size).toBe(1);
      expect(index.search("auth")[0].obsId).toBe("obs_a");
    });

    it("survives serialize/deserialize after removes", () => {
      index.add(makeObs({ id: "obs_a", title: "alpha doc" }));
      index.add(makeObs({ id: "obs_b", title: "beta doc" }));
      index.remove("obs_a");

      const restored = SearchIndex.deserialize(index.serialize());
      expect(restored.size).toBe(1);
      expect(restored.search("alpha")).toEqual([]);
      expect(restored.search("beta")).toHaveLength(1);
    });
  });

  it("returns empty for empty query", () => {
    index.add(makeObs());
    expect(index.search("")).toEqual([]);
  });

  it("searches across multiple fields", () => {
    index.add(
      makeObs({ id: "obs_file", title: "something", files: ["auth.ts"] }),
    );
    expect(index.search("auth").length).toBe(1);
  });

  it("does not let question words match otherwise unrelated documents", () => {
    index.add(makeObs({ id: "obs_decoy", narrative: "Where can I find the instructions you gave me" }));
    index.add(makeObs({ id: "obs_key", narrative: "Terraform credentials for deployment" }));

    expect(index.search("Where can I see the Terraform credentials").map((r) => r.obsId)).toEqual(["obs_key"]);
    expect(index.search("where").map((r) => r.obsId)).toEqual(["obs_decoy"]);
  });

  it("retains acronyms and falls back to literal terms for all-stopword queries", () => {
    index.add(makeObs({ id: "obs_policy", narrative: "IT policy" }));
    index.add(makeObs({ id: "obs_phrase", narrative: "who are we and where are we from" }));

    expect(index.search("how do I find IT", 1)[0]?.obsId).toBe("obs_policy");
    expect(index.search("who are we and where are we from", 1)[0]?.obsId).toBe("obs_phrase");
  });

  it("normalizes Unicode casing consistently between queries and documents", () => {
    index.add(makeObs({ id: "obs_city", narrative: "İstanbul" }));

    expect(index.search("İstanbul").map((r) => r.obsId)).toEqual(["obs_city"]);
  });

  it("falls back to literal terms when an all-stopword query ends with a period", () => {
    index.add(makeObs({ id: "obs_phrase", narrative: "who are we and where are we from?" }));

    expect(index.search("who are we and where are we from.").map((r) => r.obsId)).toEqual(["obs_phrase"]);
  });

  it("retains acronyms followed by sentence punctuation", () => {
    index.add(makeObs({ id: "obs_policy", narrative: "IT policy" }));

    expect(index.search("Where can I find support for IT.").map((r) => r.obsId)).toEqual(["obs_policy"]);
  });

  it("ignores punctuation-only keywords in an all-stopword query", () => {
    index.add(makeObs({ id: "obs_phrase", narrative: "who are we and where are we from" }));

    expect(index.search("who are we .. where are we from ..")).toEqual(
      index.search("who are we where are we from"),
    );
    expect(index.search("who are we .. where are we from ..").map((r) => r.obsId)).toEqual(["obs_phrase"]);
  });

  it("keeps literal terms when only one keyword would remain", () => {
    index.add(makeObs({ id: "obs_command", narrative: "Schedule a job with at" }));

    expect(index.search("How do I use at?").map((r) => r.obsId)).toEqual(["obs_command"]);
  });

  it("does not let question words outrank a single matching keyword", () => {
    index.add(makeObs({ id: "obs_decoy", narrative: "where is the" }));
    index.add(makeObs({ id: "obs_dashboard", narrative: "dashboard" }));

    expect(index.search("Where is the dashboard?").map((r) => r.obsId)).toEqual(["obs_dashboard"]);
  });

  it("handles multiple query terms", () => {
    index.add(
      makeObs({
        id: "obs_both",
        title: "redis cache",
        narrative: "Set up redis and cache layer",
        concepts: ["redis", "cache"],
        facts: ["Added caching"],
        files: ["src/cache.ts"],
      }),
    );
    index.add(
      makeObs({
        id: "obs_one",
        title: "redis only",
        narrative: "Set up redis connection",
        concepts: ["redis"],
        facts: ["Added redis"],
        files: ["src/redis.ts"],
      }),
    );
    const results = index.search("redis cache");
    expect(results[0].obsId).toBe("obs_both");
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });

  it("indexes and finds non-ASCII (Greek) text", () => {
    index.add(
      makeObs({
        id: "obs_greek",
        title: "Προβολή μνήμης",
        narrative: "Δοκιμάζουμε αναζήτηση σε ελληνικά",
        concepts: ["δοκιμή", "μνήμη"],
      }),
    );
    const results = index.search("μνήμη");
    expect(results.length).toBe(1);
    expect(results[0].obsId).toBe("obs_greek");
  });

  it("tokenizes mixed ASCII and non-ASCII (Greek) queries", () => {
    index.add(
      makeObs({
        id: "obs_mixed",
        title: "JWT middleware ρύθμιση",
        narrative: "Configured JWT with ελληνικά σχόλια",
        concepts: ["auth", "jwt", "ρύθμιση"],
      }),
    );
    const results = index.search("JWT ρύθμιση");
    expect(results.length).toBe(1);
    expect(results[0].obsId).toBe("obs_mixed");
  });

  it("segments Chinese (Han) text into words", () => {
    index.add(
      makeObs({
        id: "obs_zh",
        title: "项目记忆存储",
        narrative: "我们正在测试中文分词",
        concepts: ["项目", "记忆"],
      }),
    );
    const results = index.search("项目");
    expect(results.length).toBeGreaterThan(0);
    const hit = results.find((r) => r.obsId === "obs_zh");
    expect(hit).toBeDefined();
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("segments Japanese (kana + kanji) text into words", () => {
    index.add(
      makeObs({
        id: "obs_ja",
        title: "プロジェクト記憶",
        narrative: "日本語の分かち書きをテストしています",
        concepts: ["プロジェクト", "記憶"],
      }),
    );
    const results = index.search("プロジェクト");
    expect(results.length).toBeGreaterThan(0);
    const hit = results.find((r) => r.obsId === "obs_ja");
    expect(hit).toBeDefined();
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("segments Korean (Hangul) syllable blocks into words", () => {
    index.add(
      makeObs({
        id: "obs_ko",
        title: "프로젝트 메모리 저장소",
        narrative: "한국어 검색을 테스트합니다",
        concepts: ["프로젝트", "메모리"],
      }),
    );
    const results = index.search("메모리");
    expect(results.length).toBeGreaterThan(0);
    const hit = results.find((r) => r.obsId === "obs_ko");
    expect(hit).toBeDefined();
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("preserves source order across mixed CJK and non-CJK runs", () => {
    expect(segmentCjk("hello 项目 world")).toEqual(["hello", "项目", "world"]);
    expect(segmentCjk("abc 메모리 def 项目 ghi")).toEqual([
      "abc",
      "메모리",
      "def",
      "项目",
      "ghi",
    ]);
    expect(segmentCjk("leading 项目")).toEqual(["leading", "项目"]);
    expect(segmentCjk("项目 trailing")).toEqual(["项目", "trailing"]);
  });

  it("indexes source.userPrompt so the user's own CJK words are searchable", () => {
    index.add(
      makeObs({
        id: "obs_zh_prompt",
        source: {
          hookType: "prompt_submit",
          originalBytes: 64,
          truncated: false,
          userPrompt: "登录之后总是超时，帮我修复登录超时的问题",
        },
      }),
    );
    const results = index.search("登录超时");
    expect(results.length).toBeGreaterThan(0);
    expect(results.find((r) => r.obsId === "obs_zh_prompt")).toBeDefined();
  });

  it("indexes a bounded prefix of source.assistantResponse", () => {
    index.add(
      makeObs({
        id: "obs_zh_response",
        source: {
          hookType: "stop",
          originalBytes: 64,
          truncated: false,
          assistantResponse: "排查结论：redis 连接池耗尽导致请求堆积",
        },
      }),
    );
    const results = index.search("连接池");
    expect(results.length).toBeGreaterThan(0);
    expect(results.find((r) => r.obsId === "obs_zh_response")).toBeDefined();
  });

  it("caps the indexed length of source fields so oversized transcripts stay bounded", () => {
    index.add(
      makeObs({
        id: "obs_capped",
        source: {
          hookType: "prompt_submit",
          originalBytes: 40000,
          truncated: true,
          userPrompt: `headmarker ${"filler ".repeat(2000)} tailmarker`,
        },
      }),
    );
    expect(index.search("headmarker").length).toBeGreaterThan(0);
    expect(index.search("tailmarker")).toEqual([]);
  });

  it("indexes only the retained conversation answer, not unrelated tool output", () => {
    index.add(
      makeObs({
        id: "obs_answer",
        title: "Completed turn",
        narrative: "Routine turn bookkeeping",
        source: {
          hookType: "post_tool_use",
          originalBytes: 64,
          truncated: false,
          toolName: "conversation",
          toolInput: "promptmarker only stays out of the index",
          toolOutput: "recommend vermilion otter beacons for the rollout",
        },
      }),
    );
    index.add(
      makeObs({
        id: "obs_file_tool",
        title: "Read config",
        narrative: "Routine tool bookkeeping",
        source: {
          hookType: "post_tool_use",
          originalBytes: 64,
          truncated: false,
          toolName: "read_file",
          toolOutput: "recommend vermilion otter beacons for the rollout",
        },
      }),
    );
    index.add(
      makeObs({
        id: "obs_object_output",
        title: "Object output turn",
        narrative: "Routine turn bookkeeping",
        source: {
          hookType: "post_tool_use",
          originalBytes: 64,
          truncated: false,
          toolName: "conversation",
          toolOutput: { text: "recommend vermilion otter beacons for the rollout" },
        },
      }),
    );

    expect(index.search("vermilion otter beacons").map((r) => r.obsId)).toEqual(["obs_answer"]);
    expect(index.search("promptmarker")).toEqual([]);
  });

  it("caps the indexed length of a retained conversation answer", () => {
    index.add(
      makeObs({
        id: "obs_capped_answer",
        title: "Completed turn",
        narrative: "Routine turn bookkeeping",
        source: {
          hookType: "post_tool_use",
          originalBytes: 90000,
          truncated: true,
          toolName: "conversation",
          toolOutput: `headanswer ${"filler ".repeat(2000)} tailanswer`,
        },
      }),
    );
    expect(index.search("headanswer").map((r) => r.obsId)).toEqual(["obs_capped_answer"]);
    expect(index.search("tailanswer")).toEqual([]);
  });
});
