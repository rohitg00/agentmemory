import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const mockKv = {
  get: vi.fn(),
  set: vi.fn(),
  list: vi.fn(),
  delete: vi.fn(),
};

const mockSdk = {
  registerFunction: vi.fn(),
};

const mockProvider = {
  name: "test",
  compress: vi.fn(),
  summarize: vi.fn(),
};

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../src/functions/audit.js", () => ({
  recordAudit: vi.fn(),
}));

import { registerSkillExtractFunctions } from "../src/functions/skill-extract.js";
import { KV } from "../src/state/schema.js";
import type { ProceduralMemory } from "../src/types.js";
import { mockKV, mockSdk as createSdk } from "./helpers/mocks.js";

const draft = "<skill><sources>O1,O2</sources><trigger>t</trigger><title>Draft</title><steps><step>one</step><step>two</step></steps></skill>";

describe("skill-extract", () => {
  let handlers: Record<string, Function>;

  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    vi.clearAllMocks();
    mockKv.get.mockResolvedValue(null);
    mockKv.set.mockResolvedValue(undefined);
    mockKv.list.mockResolvedValue([]);

    handlers = {};
    mockSdk.registerFunction.mockImplementation((idOrMeta: any, handler: any) => {
      const id = typeof idOrMeta === "string" ? idOrMeta : idOrMeta.id;
      handlers[id] = handler;
    });

    registerSkillExtractFunctions(mockSdk as any, mockKv as any, mockProvider);
  });

  it("registers all skill functions", () => {
    expect(handlers["mem::skill-extract"]).toBeDefined();
    expect(handlers["mem::skill-list"]).toBeDefined();
    expect(handlers["mem::skill-match"]).toBeDefined();
  });

  it("skill-extract requires sessionId", async () => {
    const result = await handlers["mem::skill-extract"]({});
    expect(result.success).toBe(false);
  });

  it("skill-extract returns error for missing session", async () => {
    mockKv.get.mockReturnValue(Promise.resolve(null));
    const result = await handlers["mem::skill-extract"]({
      sessionId: "nonexistent",
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("session not found");
  });

  it("skill-extract parses LLM response into ProceduralMemory", async () => {
    mockKv.get.mockImplementation((scope: string, key: string) => {
      if (scope === KV.observations("s1")) return Promise.resolve(rows.find(row => row.id === key));
      if (scope === "mem:sessions")
        return Promise.resolve({ id: "s1", project: "test", status: "completed" });
      if (scope === "mem:summaries")
        return Promise.resolve({
          sessionId: "s1",
          project: "test",
          title: "Fix auth bug",
          narrative: "Debugged and fixed JWT expiration",
          keyDecisions: ["Switch to RS256"],
          filesModified: ["auth.ts"],
          concepts: ["authentication", "JWT"],
          createdAt: new Date().toISOString(),
          observationCount: 10,
        });
      return Promise.resolve(null);
    });

    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: `obs${i}`,
      sessionId: "s1",
      timestamp: new Date().toISOString(),
      type: "file_edit",
      title: `Edit auth.ts step ${i}`,
      narrative: `Modified JWT validation logic step ${i}`,
      importance: 7,
      concepts: ["JWT"],
      files: ["auth.ts"],
      facts: [],
    }));
    mockKv.list.mockResolvedValue(rows);

    mockProvider.summarize.mockResolvedValue(`
<skill>
<sources>O5, O2</sources>
<trigger>When the agent encounters JWT authentication failures or token expiration issues</trigger>
<title>Fix JWT Token Expiration</title>
<steps>
<step>Check the JWT library configuration for clock skew tolerance</step>
<step>Verify the signing algorithm matches between issuer and verifier</step>
<step>Update token expiration to use RS256 with proper key rotation</step>
</steps>
<expected_outcome>JWT auth works reliably with proper expiration handling</expected_outcome>
<tags>jwt,authentication,security</tags>
</skill>
    `);

    const result = await handlers["mem::skill-extract"]({ sessionId: "s1" });
    expect(result.success).toBe(true);
    expect(result.extracted).toBe(true);
    expect(result.skill.name).toBe("Fix JWT Token Expiration");
    expect(result.skill.steps).toHaveLength(3);
    expect(result.skill.sourceObservationIds).toEqual(["obs4", "obs1"]);
    expect(result.skill.triggerCondition).toContain("JWT");
    expect(mockKv.set).toHaveBeenCalled();
  });

  it("skill-extract returns no-skill for exploratory sessions", async () => {
    mockKv.get.mockImplementation((scope: string, key: string) => {
      if (scope === KV.observations("s1")) return Promise.resolve(rows.find(row => row.id === key));
      if (scope === "mem:sessions") return Promise.resolve({ id: "s1", project: "test", status: "completed" });
      if (scope === "mem:summaries")
        return Promise.resolve({
          sessionId: "s1",
          project: "test",
          title: "Explore codebase",
          narrative: "Browsed files",
          keyDecisions: [],
          filesModified: [],
          concepts: [],
          createdAt: new Date().toISOString(),
          observationCount: 3,
        });
      return Promise.resolve(null);
    });
    const rows = Array.from({ length: 4 }, (_, i) => ({
      id: `obs${i}`,
      sessionId: "s1",
      timestamp: new Date().toISOString(),
      type: "file_read",
      title: `Read file ${i}`,
      importance: 5,
      concepts: [],
      files: [],
      facts: [],
      narrative: "",
    }));
    mockKv.list.mockResolvedValue(rows);
    const unclosed = draft.replace("</skill>", "");
    const steps = "<steps><step>one</step><step>two</step></steps>";
    const outside = `${draft.replace(steps, "")}\nFor example: ${steps}`;
    for (const response of ["<no-skill/>", `${draft}\n<no-skill/>`, `${unclosed}\n<no-skill/>`, outside]) {
      mockProvider.summarize.mockResolvedValue(response);
      const result = await handlers["mem::skill-extract"]({ sessionId: "s1" });
      expect(result.success).toBe(true);
      expect(result.extracted).toBe(false);
    }
    const quoting = draft.replace("one", "<![CDATA[Write <no-skill /> to the fixture]]>");
    const quotingItself = draft.replace("one", "<![CDATA[Append </skill> after <skill> in the fixture]]>");
    for (const response of [`<no-skill/>\n${draft}`, `<no-skill>\n${draft}`, unclosed, `${unclosed}\n${draft}`, quoting, quotingItself]) {
      mockProvider.summarize.mockResolvedValue(response);
      expect(await handlers["mem::skill-extract"]({ sessionId: "s1" })).toMatchObject({ success: true, extracted: true });
    }
    // Cut off by the token limit, with many quoted sections.
    mockProvider.summarize.mockResolvedValue(`<skill>${"<step><![CDATA[run a]]></step>".repeat(2_000)}`);
    expect(await handlers["mem::skill-extract"]({ sessionId: "s1" })).toMatchObject({ success: true, extracted: false });
    mockProvider.summarize.mockResolvedValue(draft.replace("one", "Drop the text before </think>"));
    expect(await handlers["mem::skill-extract"]({ sessionId: "s1" })).toMatchObject({ extracted: true, skill: { name: "Draft" } });
    const final = draft.replace("Draft", "Final").replace("one", "three").replace("two", "four");
    mockProvider.summarize.mockResolvedValue(`${draft}\n<no-skill/>\n${final}`);
    expect(await handlers["mem::skill-extract"]({ sessionId: "s1" })).toMatchObject({
      extracted: true, skill: { name: "Final", steps: ["three", "four"] },
    });
  });

  async function fixture() {
    const kv = mockKV();
    const sdk = createSdk();
    registerSkillExtractFunctions(sdk as never, kv as never, mockProvider);
    async function seed(sessionId: string, project = "app", agentId = "alpha") {
      await kv.set(KV.sessions, sessionId, { id: sessionId, project, agentId, status: "completed" });
      await kv.set(KV.summaries, sessionId, {
        sessionId, project, title: "Work", narrative: "", keyDecisions: [], filesModified: [], concepts: [],
      });
      for (const i of [2, 0, 1, 3]) {
        const id = sessionId + "-" + i;
        await kv.set(KV.observations(sessionId), id, {
          id, sessionId, agentId, captureProject: project, timestamp: new Date(i).toISOString(),
          importance: i === 0 ? 1 : 5, title: "Action " + i, type: "file_edit",
        });
      }
    }
    await seed("s1");
    mockProvider.summarize.mockResolvedValue(draft);
    const extract = (sessionId = "s1") => sdk.trigger("mem::skill-extract", { sessionId });
    const skills = () => kv.list<ProceduralMemory>(KV.procedural);
    return { seed, kv, sdk, extract, skills };
  }

  it("rejects missing, duplicated and invented citations, then saves only the cited prompt rows on retry", async () => {
    const { extract, skills } = await fixture();
    for (const sources of ["", "<sources>O1</sources>", "<sources>O1,O1</sources>", "<sources>O1,O2,O4</sources>"]) {
      mockProvider.summarize.mockResolvedValueOnce(draft.replace("<sources>O1,O2</sources>", sources));
      expect(await extract()).toMatchObject({ extracted: false });
    }
    expect(await skills()).toEqual([]);
    expect(await extract()).toMatchObject({
      extracted: true, skill: { sourceObservationIds: ["s1-1", "s1-2"] },
    });
    const prompt = mockProvider.summarize.mock.calls[0][1];
    expect(prompt).toContain("[O1] [file_edit] Action 1");
    expect(prompt).not.toContain("Action 0");
  });

  it("rejects a mixed project or agent before sending its shared summary to the provider", async () => {
    const { extract, kv, skills } = await fixture();
    for (const scope of [{ agentId: "beta" }, { captureProject: "other" }, { sessionId: "s2" }]) {
      await kv.set(KV.observations("s1"), "foreign", { id: "foreign", sessionId: "s1", ...scope });
      expect(await extract()).toMatchObject({ success: false });
    }
    expect(mockProvider.summarize).not.toHaveBeenCalled();
    expect(await skills()).toEqual([]);
  });

  it("only reinforces identical procedures once per session within the project and agent", async () => {
    const { seed, extract, sdk, skills } = await fixture();
    await seed("s2");
    await seed("s3", "other");
    await seed("s4", "app", "beta");
    await extract();
    await Promise.all([extract("s2"), extract("s2")]);
    const [first] = await skills();
    expect(first).toMatchObject({
      project: "app", agentId: "alpha", frequency: 2, strength: 0.75, sourceSessionIds: ["s1", "s2"],
      sourceObservationIds: ["s2-1", "s2-2", "s1-1", "s1-2"],
    });
    expect(await extract()).toMatchObject({ reinforced: false, skill: first });
    await extract("s3");
    await extract("s4");
    expect(await skills()).toHaveLength(3);
    const scope = { project: "app", agentId: "alpha" };
    expect(await sdk.trigger("mem::skill-list", scope)).toEqual({ success: true, skills: [first], total: 1 });
    expect(await sdk.trigger("mem::skill-match", { ...scope, query: "draft" }))
      .toMatchObject({ matches: [{ skill: first }] });
  });

  it("respects the isolated agent by default for extraction and lookup", async () => {
    const { seed, extract, sdk } = await fixture();
    await seed("s2", "app", "beta");
    await extract("s2");
    vi.stubEnv("AGENT_ID", "alpha");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    expect(await extract("s2")).toMatchObject({ success: false });
    expect(mockProvider.summarize).toHaveBeenCalledOnce();
    await extract();
    expect(await sdk.trigger("mem::skill-list", {})).toMatchObject({ skills: [{ agentId: "alpha" }] });
    for (const agentId of ["beta", "*"]) {
      expect(await sdk.trigger("mem::skill-list", { agentId })).toMatchObject({ skills: [] });
      expect(await sdk.trigger("mem::skill-extract", { sessionId: "s2", agentId })).toMatchObject({ success: false });
    }
  });

  it("does not save a skill after its sources are forgotten during extraction", async () => {
    const { extract, kv, skills } = await fixture();
    mockProvider.summarize.mockImplementationOnce(async () => {
      await kv.delete(KV.sessions, "s1");
      return draft;
    });
    expect(await extract()).toMatchObject({ success: false });
    expect(await skills()).toEqual([]);
  });

  it.each(["deleted", "edited"])("rejects reinforcement when a cited observation is %s during extraction", async change => {
    const { seed, kv, extract, skills } = await fixture();
    await extract();
    const before = structuredClone(await skills());
    await seed("s2");
    mockProvider.summarize.mockImplementationOnce(async () => {
      const scope = KV.observations("s2");
      if (change === "deleted") await kv.delete(scope, "s2-2");
      else await kv.update(scope, "s2-2", [{ path: "title", value: "Different action" }]);
      return draft;
    });
    expect(await extract("s2")).toMatchObject({ success: false });
    expect(await skills()).toEqual(before);
  });

  it("skill-list returns sorted by strength", async () => {
    mockKv.list.mockResolvedValue([
      { id: "s1", name: "Low", strength: 0.3 },
      { id: "s2", name: "High", strength: 0.9 },
    ]);
    const result = await handlers["mem::skill-list"]({});
    expect(result.skills[0].name).toBe("High");
  });

  it("skill-match finds relevant skills", async () => {
    mockKv.list.mockResolvedValue([
      {
        id: "s1",
        name: "Fix JWT Auth",
        triggerCondition: "JWT failures",
        tags: ["jwt", "auth"],
        steps: ["check config", "update key"],
        strength: 0.8,
      },
      {
        id: "s2",
        name: "Deploy Docker",
        triggerCondition: "container deployment",
        tags: ["docker", "deploy"],
        steps: ["build image", "push"],
        strength: 0.7,
      },
    ]);

    const result = await handlers["mem::skill-match"]({
      query: "JWT authentication token expired",
    });
    expect(result.matches.length).toBe(1);
    expect(result.matches[0].skill.name).toBe("Fix JWT Auth");
  });
});
