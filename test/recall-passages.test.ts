import { describe, expect, it } from "vitest";
import { buildRecallResponse } from "../src/functions/recall-response.js";
import type { SearchResult } from "../src/types.js";

function note(id: string, narrative: string): SearchResult {
  return {
    sessionId: "memory", score: 1, layer: "memory",
    observation: {
      id, sessionId: "memory", agentId: id, timestamp: "2026-01-01T00:00:00Z",
      type: "decision", memoryType: "fact", title: "Notes", narrative,
      facts: [], concepts: [], files: [], importance: 7,
    },
  };
}

const padding = "progress ".repeat(500);

function pack(rows: SearchResult[], budget: number, query = "quartz handoff") {
  const response = buildRecallResponse(rows, "narrative", budget, query);
  if (response.format !== "narrative") throw new Error("expected narrative");
  const used = response.results.reduce((n, r) => n + Math.ceil(JSON.stringify(r).length / 3), 0);
  expect(response.tokens_used).toBe(used);
  expect(used).toBeLessThanOrEqual(budget);
  for (const [i, result] of response.results.entries()) {
    expect(result.obsId).toBe(rows[i].observation.id);
    expect(result.agentId).toBe(rows[i].observation.agentId);
    expect(rows[i].observation.narrative).toContain(result.narrative);
    expect(response.text).toContain(result.narrative);
  }
  return response;
}

describe("budgeted narrative passages", () => {
  it("keeps evidence and source agents from two long notes in rank order", () => {
    const rows = [
      note("worker", "quartz ".repeat(400) + "Quartz customer handoff due Tuesday." + padding),
      note("bot", padding + "quartz handoff in room four."),
      note("third", padding),
    ];
    const original = structuredClone(rows);
    const response = pack(rows, 400);
    expect(response.results).toHaveLength(2);
    expect(response.results.every((row) => row.content_truncated && row.memoryType === "fact")).toBe(true);
    expect(response.text).toContain("due Tuesday");
    expect(response.text).toContain("room four");
    expect(response.excluded_by_budget).toBe(1);
    expect(response.excluded_results[0].obsId).toBe("third");
    expect(rows).toEqual(original);
  });

  it("fits two complete linked sentences below the normal split threshold in either order", () => {
    const first = note("worker", padding + "\nThe Quartz rollout uses River Review.\n" + padding);
    const second = note("bot", padding + "\nDana signed on Friday.\n" + padding);
    first.observation.title = "Quartz rollout";
    second.observation.title = "River Review";
    const query = "Who signed the Quartz rollout?";
    for (const rows of [[first, second], [second, first]]) {
      const response = pack([...rows, note("other", padding)], 200, query);
      expect(response.results.map(r => r.narrative).sort()).toEqual([
        "Dana signed on Friday.", "The Quartz rollout uses River Review.",
      ]);
      expect(response.results.every(r => r.content_truncated)).toBe(true);
      expect(response.excluded_results.map(r => r.obsId)).toEqual(["other"]);
      expect(pack(rows, response.tokens_used, query).results).toEqual(response.results);
      expect(pack(rows, response.tokens_used - 1, query).results).toHaveLength(1);
    }
  });

  it("keeps the primary preview if the second title is unrelated, nested or too costly", () => {
    const first = note("owner", "Quartz rollout used River Reviews. " + padding);
    first.observation.title = "Quartz rollout";
    const query = "Who signed the Quartz rollout?";
    const primary = pack([first], 200, query);
    for (const title of ["Unrelated", "River Review", "Quartz", "Quartz rollout"]) {
      const other = note("other", "Dana signed. " + padding);
      other.observation.title = title;
      expect(pack([first, other], 200, query).results).toEqual(primary.results);
    }
    const large = note("agent".repeat(200), "Dana signed.");
    large.observation.title = "River Reviews";
    expect(pack([first, large], 200, query).results).toEqual(primary.results);
  });

  it("keeps short notes intact while comparing two named sources", () => {
    const first = note("owner", "Cedar closed on Monday.");
    const second = note("worker", "Cobalt closed on Tuesday.\n" + padding);
    first.observation.title = "Cedar";
    second.observation.title = "Cobalt";
    const page = pack([first, second], 200, "When did Cedar and Cobalt close?");
    expect(page.results[0].content_truncated).toBeUndefined();
    expect(page.results[1]).toMatchObject({ narrative: "Cobalt closed on Tuesday.", content_truncated: true });
    expect(page.truncated).toBe(true);
    expect(page.excluded_by_budget).toBe(0);
  });

  it("keeps a distinctive decision visible when a matching writer label dominates the log", () => {
    const status = "Builder: archive queued.\nBUILDER: archive pending.\n".repeat(30);
    const decision = "Reviewer: Zephyr was approved on Tuesday.";
    const row = note("coordinator", status + padding + "\n" + decision + "\n" + padding);
    const page = pack([row], 170, "builder archive zephyr");
    expect(page.results[0].narrative).toContain(decision);
    expect(page.results[0].content_truncated).toBe(true);
    expect(pack([row], 170, "builder").text).toContain("archive queued");
  });

  it("keeps ordinary prose and a single matching label on the original distinct-term rule", () => {
    const prose = "The builder checks the archive. ".repeat(60);
    for (const prefix of ["", "Builder: "]) {
      const row = note("bot", prefix + prose + padding + "Zephyr was approved.");
      expect(pack([row], 170, "builder archive zephyr").text).toContain("checks the archive");
    }
  });

  it("keeps the decision and its qualification together ahead of lower-ranked excerpts", () => {
    const primary = note("owner", "Quartz handoff approved. " + "review ".repeat(105) + "Approval expires on Tuesday. " + padding);
    const others = ["cloud", "bot", "observer", "extra"].map((id) => note(id, padding + "Quartz handoff " + id));
    const page = pack([primary, ...others], 1200);
    expect(page.results.map((row) => row.obsId)).toEqual(["owner", "cloud", "bot"]);
    expect(page.results[0].narrative).toContain("Approval expires on Tuesday.");
    expect(page.results[1].narrative).toContain("Quartz handoff cloud");
    expect(page.results[2].narrative).toContain("Quartz handoff bot");
    expect(page.excluded_results.map((row) => row.obsId)).toEqual(["observer", "extra"]);
    expect(page.tokens_used).toBe(1200);
  });

  it("returns unused space from a short note to a longer one in either order", () => {
    const short = note("a", "quartz handoff 10:00");
    const long = note("b", padding + "quartz handoff Friday");
    for (const rows of [[short, long], [long, short]]) {
      const page = pack(rows, 400);
      expect(page.results).toHaveLength(2);
      expect(page.tokens_used).toBeGreaterThanOrEqual(399);
      expect(page.results.find((r) => r.obsId === "a")?.content_truncated).toBeUndefined();
      expect(page.text).toContain("Friday");
    }
  });

  it("fits escaped text and preserves UTF-16 pairs on both edges", () => {
    const filler = "\u{1f680}\"\\\n".repeat(300);
    const row = note("bot", filler + "Quartz Handoff" + filler);
    for (let budget = 130; budget < 160; budget++) {
      const { narrative } = pack([row], budget).results[0];
      expect(narrative).toContain("Quartz Handoff");
      expect(narrative).not.toMatch(/[\uD800-\uDFFF]/u);
    }
  });

  it("finds a literal inside an unsegmented passage and preserves the prefix when no term matches", () => {
    const row = note("a", "Start here. " + padding + "明天交接时间是上午十点");
    expect(pack([row], 170, "交接时间").text).toContain("上午十点");
    expect(pack([row], 170, 'What is "交接时间"?').text).toContain("上午十点");
    expect(pack([row], 170, "unmatched").results[0].narrative.startsWith("Start here.")).toBe(true);
  });

  it("centers previews on inflected keywords instead of question words", () => {
    const row = note("a", "What did we do with the notes?" + padding + "They migrated all databases on Friday.");
    expect(pack([row], 170, "What did we migrate?").text).toContain("migrated all databases");
  });

  it("prefers a complete phrase over partial word matches", () => {
    const row = note("a", "A noncanary deployment runs nightly. " + padding + "Canary deploy starts Friday.");
    expect(pack([row], 170, "canary deploy").text).toContain("starts Friday");
  });

  it("finds a URL path after a hostname without accepting a longer endpoint", () => {
    const row = note("a", "API users call /api/usersExtra. " + padding + "GET https://example.com/api/users returns accounts.");
    expect(pack([row], 170, "/api/users").text).toContain("returns accounts");
  });

  it("prefers the exact endpoint to a nested or longer route", () => {
    const earlier = "See /internal/api/users, https://example.com/internal/api/users or /api/users/42. ";
    for (const route of ["/api/users", "https://example.com:8443/api/users"]) {
      const row = note("a", earlier + padding + "GET " + route + " lists everyone.");
      expect(pack([row], 170, "/api/users").text).toContain("lists everyone");
    }
  });

  it("matches exact paths after non-HTTP authorities ahead of keyword-only mentions", () => {
    const row = note("a", "Daily exports run at midnight. See s3://staging/tmp/exports/daily. " + padding +
      "Billing reports live at s3://example-bucket/exports/daily.");
    expect(pack([row], 170, "/exports/daily").text).toContain("Billing reports");
  });

  it("counts the quoted host and endpoint together in one URL", () => {
    const row = note("a", "prod.example.com is online. " + padding + "Use /api/users in development. " + padding +
      "GET https://prod.example.com/api/users returns active accounts.");
    const queries = [
      'What does "/api/users" return on "prod.example.com"?',
      'On "prod.example.com", what does "/api/users" return?',
    ];
    for (const query of queries) expect(pack([row], 170, query).text).toContain("returns active accounts");
  });

  it("breaks equal coverage ties in query order", () => {
    const row = note("a", "Literal types have dedicated tests. " + padding + "Use as const to keep inferred values narrow.");
    expect(pack([row], 170, 'Why does "as const" preserve "literal types"?').text).toContain("inferred values");
    expect(pack([row], 170, 'Compare "literal types" with "as const"').text).toContain("dedicated tests");

    const pairs = note("b", "Staging mirrors test. " + padding + "Staging mirrors production.");
    expect(pack([pairs], 170, 'Compare "staging", "production" and "test"').text).toContain("mirrors production");
  });

  it("prefers a comparison over a separate mention of either quoted term", () => {
    const row = note("a", "Staging is online. " + padding + "Production is online. " + padding +
      "Staging mirrors production without real customer data.");
    for (const query of ['What is the difference between "staging" and "production"?', 'Compare "production" and "staging"']) {
      expect(pack([row], 170, query).text).toContain("without real customer data");
    }
  });

  it("preserves contiguous code phrases when comparing quoted terms", () => {
    const row = note("a", "Compare const and satisfies. " + padding + "Use as const for literals and satisfies to validate.");
    expect(pack([row], 170, "Compare `as const` and `satisfies`").text).toContain("for literals");
  });

  it("prefers exact query terms when two passages cover the same stems", () => {
    const row = note("a", "The users handler returns a list. " + padding + "The user handler returns one profile.");
    expect(pack([row], 170, "What does the user handler return?").text).toContain("one profile");
  });

  it("preserves stop words inside code phrases and falls back when the phrase is missing", () => {
    const row = note("a", "Use const for variables. " + padding + "Use `as const` to preserve literal types.");
    for (const query of ["What does `as const` do?", 'What does "as const" do?']) {
      expect(pack([row], 170, query).text).toContain("literal types");
    }
    expect(pack([row], 170, "What does `unknown` mean for literal types?").text).toContain("literal types");
  });

  it.each(["C++", "C#"])("keeps a literal %s query visible even without long words", (query) => {
    const row = note("a", padding + "Use " + query + " for the runtime.");
    expect(pack([row], 170, query.toLowerCase()).text).toContain("for the runtime");
  });

  it("preserves a large leading identity, the true minimum and unbudgeted output", () => {
    const leading = note("a".repeat(320), padding + "quartz handoff");
    const rows = [leading, note("b", "next")];
    const tiny = pack(rows, 1);
    expect(tiny.minimum_budget).toBeGreaterThan(200);
    expect(pack(rows, tiny.minimum_budget!).results).toHaveLength(1);
    expect(pack(rows, 400).results[0].narrative).toContain("quartz handoff");
    expect(buildRecallResponse(rows, "narrative", undefined, "handoff"))
      .toEqual(buildRecallResponse(rows, "narrative"));
    expect(buildRecallResponse(rows, "full", 400, "handoff")).toEqual(buildRecallResponse(rows, "full", 400));
    expect(buildRecallResponse([note("worker", "value")], "compact").results[0]).toMatchObject({ agentId: "worker" });
  });
});
