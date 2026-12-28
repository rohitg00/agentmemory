import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const { recordAccessBatch } = vi.hoisted(() => ({
  recordAccessBatch: vi.fn(),
}));

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/functions/access-tracker.js", () => ({
  recordAccessBatch,
}));

import { registerApiTriggers } from "../src/triggers/api.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { DedupMap } from "../src/functions/dedup.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import {
  getSearchIndex,
  registerSearchFunction,
  setEmbeddingProvider,
  setHybridRanker,
  setVectorIndex,
} from "../src/functions/search.js";
import { HybridSearch } from "../src/state/hybrid-search.js";
import { SearchIndex } from "../src/state/search-index.js";
import { KV } from "../src/state/schema.js";
import { VectorIndex } from "../src/state/vector-index.js";
import type { CompressedObservation } from "../src/types.js";

type Handler = (req: unknown) => Promise<{ status_code: number; body: Record<string, unknown> }>;

function createHarness() {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  const routes = new Map<string, Handler>();
  const registerFunction = sdk.registerFunction.bind(sdk);
  sdk.registerFunction = (idOrOpts, handler, options) => {
    const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
    routes.set(id, handler as Handler);
    registerFunction(idOrOpts, handler, options);
  };

  registerObserveFunction(sdk as never, kv as never, new DedupMap());
  registerCaptureFunctions(sdk as never, kv as never);
  registerSearchFunction(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never);

  const post = async (fnId: string, body: Record<string, unknown>) =>
    routes.get(fnId)!({
      method: "POST",
      headers: { "content-type": "application/json" },
      query_params: {},
      body,
    });

  return { sdk, kv, post };
}

function resultIds(body: Record<string, unknown>): string[] {
  const results = (body.results ?? []) as Array<{ observation?: CompressedObservation; obsId?: string }>;
  return results.map((item) => item.observation?.id ?? item.obsId ?? "");
}

describe("same-turn prompt_submit self-recall prevention", () => {
  beforeEach(() => {
    recordAccessBatch.mockClear();
    getSearchIndex().clear();
    setHybridRanker(null);
    setVectorIndex(null);
    setEmbeddingProvider(null);
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    vi.stubEnv("AGENT_ID", "");
  });

  afterEach(() => {
    getSearchIndex().clear();
    setHybridRanker(null);
    setVectorIndex(null);
    setEmbeddingProvider(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("excludes the current prompt_submit by observationId while keeping earlier same-session observations", async () => {
    const { post } = createHarness();
    const sessionId = "ses_same_turn_exclude";
    const priorTime = "2026-12-23T10:00:00.000Z";
    const turnTime = "2026-12-23T10:05:00.000Z";

    const prior = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: priorTime,
      data: { prompt: "shared recall anchor from earlier turn" },
    });
    expect(prior.status_code).toBe(201);
    const priorId = prior.body.observationId as string;
    expect(priorId).toMatch(/^obs_/);

    const current = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: turnTime,
      data: { prompt: "shared recall anchor current sentinel 7f0c9a21" },
    });
    expect(current.status_code).toBe(201);
    const currentId = current.body.observationId as string;
    expect(currentId).toMatch(/^obs_/);
    expect(currentId).not.toBe(priorId);

    const unfiltered = await post("api::search", {
      query: "shared recall anchor current sentinel 7f0c9a21",
      limit: 5,
      format: "full",
    });
    expect(unfiltered.status_code).toBe(200);
    expect(resultIds(unfiltered.body)).toContain(currentId);
    expect(resultIds(unfiltered.body)).toContain(priorId);

    recordAccessBatch.mockClear();
    const filtered = await post("api::search", {
      query: "shared recall anchor current sentinel 7f0c9a21",
      limit: 1,
      format: "full",
      excludeObservationIds: [` ${currentId} `, currentId],
    });
    expect(filtered.status_code).toBe(200);
    expect(resultIds(filtered.body)).toEqual([priorId]);
    expect(recordAccessBatch).toHaveBeenCalledWith(expect.anything(), [priorId]);
  });

  it("distinguishes identical prompts across sessions when timestamps tie", async () => {
    const { post } = createHarness();
    const currentTime = "2026-12-23T10:05:00.000Z";
    const query = "identical sentinel deployment prompt";
    const observe = async (sessionId: string, timestamp: string, prompt = query) => {
      const result = await post("api::observe", {
        hookType: "prompt_submit", sessionId, timestamp, project: "repro", cwd: "/tmp/repro", data: { prompt },
      });
      expect(result.status_code).toBe(201);
      return result.body.observationId as string;
    };
    const prior = await observe("active", "2026-12-23T10:04:59.999Z", query + " earlier");
    const other = await observe("other", "2026-12-23T11:05:00+01:00");
    const current = await observe("active", currentTime);
    expect(new Set([prior, other, current]).size).toBe(3);
    for (const format of ["compact", "full"]) {
      const recall = async (filters: Record<string, unknown>) => {
        const result = await post("api::search", { query, format, limit: 5, ...filters });
        expect(result.status_code).toBe(200);
        return resultIds(result.body).sort();
      };
      expect(await recall({})).toEqual([prior, other, current].sort());
      expect(await recall({ excludeObservationIds: [current] })).toEqual([prior, other].sort());
      expect(await recall({ createdBefore: currentTime })).toEqual([prior]);
      expect(await recall({ createdBefore: currentTime, excludeObservationIds: [prior] })).toEqual([]);
    }
  });

  it("enforces an exclusive createdBefore boundary across exact and timezone-offset timestamps", async () => {
    const { post } = createHarness();
    const sessionId = "ses_same_turn_cutoff";
    const priorTime = "2026-12-23T10:00:00.000Z";
    const turnStart = "2026-12-23T10:05:00.000Z";
    const afterStart = "2026-12-23T10:05:00.250Z";

    const prior = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: priorTime,
      data: { prompt: "shared boundary anchor earlier turn" },
    });
    const priorId = prior.body.observationId as string;

    const atBoundary = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: turnStart,
      data: { prompt: "shared boundary anchor exact turn nonce a1b2c3" },
    });
    const atBoundaryId = atBoundary.body.observationId as string;

    const later = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: afterStart,
      data: { prompt: "shared boundary anchor post turn nonce d4e5f6" },
    });
    const laterId = later.body.observationId as string;

    for (const createdBefore of [turnStart, "2026-12-23T12:05:00+02:00"]) {
      const res = await post("api::search", {
        query: "shared boundary anchor exact turn nonce a1b2c3 post turn nonce d4e5f6",
        limit: 1,
        format: "full",
        createdBefore,
      });
      expect(res.status_code).toBe(200);
      const ids = resultIds(res.body);
      expect(ids).toEqual([priorId]);
      expect(ids).not.toContain(atBoundaryId);
      expect(ids).not.toContain(laterId);
    }
  });

  it("filters vector and hybrid candidates before limits without displacing earlier same-session hits", async () => {
    const { kv, post } = createHarness();
    const vectors = new VectorIndex();
    const embed = vi.fn(async (text: string) => {
      if (text.includes("sentinel-now")) return new Float32Array([1, 0]);
      return new Float32Array([0.9, 0.4359]);
    });
    setVectorIndex(vectors);
    setEmbeddingProvider({ name: "test", dimensions: 2, embed, embedBatch: async (ts) => Promise.all(ts.map(embed)) });
    const hybrid = new HybridSearch(getSearchIndex(), vectors, { name: "test", dimensions: 2, embed, embedBatch: async (ts) => Promise.all(ts.map(embed)) }, kv as never, 0.4, 0.6, 0);
    setHybridRanker(hybrid.search.bind(hybrid));

    const sessionId = "ses_hybrid_self_recall";
    const prior = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:00:00.000Z",
      data: { prompt: "earlier session architecture note" },
    });
    const priorId = prior.body.observationId as string;

    const current = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:05:00.000Z",
      data: { prompt: "sentinel-now current user prompt" },
    });
    const currentId = current.body.observationId as string;

    const vectorSearch = vi.spyOn(vectors, "search");
    const expectOnlyPriorCandidate = () => {
      expect(vectorSearch).toHaveBeenCalled();
      for (const result of vectorSearch.mock.results) {
        expect(result.type).toBe("return");
        expect(result.value.map(hit => hit.obsId)).toEqual([priorId]);
      }
      vectorSearch.mockClear();
    };

    const byId = await post("api::search", {
      query: "sentinel-now current user prompt",
      limit: 1,
      format: "compact",
      excludeObservationIds: [currentId],
    });
    expect(byId.status_code).toBe(200);
    expect(resultIds(byId.body)).toEqual([priorId]);
    expectOnlyPriorCandidate();

    const byTime = await post("api::search", {
      query: "sentinel-now current user prompt",
      limit: 1,
      format: "compact",
      createdBefore: "2026-12-23T10:05:00.000Z",
    });
    expect(byTime.status_code).toBe(200);
    expect(resultIds(byTime.body)).toEqual([priorId]);
    expectOnlyPriorCandidate();
  });

  it("still enforces createdBefore when a deserialized index entry lacks a cached timestamp", async () => {
    const { kv, post } = createHarness();
    const sessionId = "ses_legacy_timestamp";

    const prior = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:00:00.000Z",
      data: { prompt: "legacy index anchor older memory" },
    });
    const priorId = prior.body.observationId as string;

    const current = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:05:00.000Z",
      data: { prompt: "legacy index anchor current turn" },
    });
    const currentId = current.body.observationId as string;

    const serialized = JSON.parse(getSearchIndex().serialize()) as {
      entries: Array<[string, Record<string, unknown>]>;
    };
    for (const [, entry] of serialized.entries) delete entry.timestamp;
    getSearchIndex().restoreFrom(SearchIndex.deserialize(JSON.stringify(serialized)));

    const storedCurrent = await kv.get<CompressedObservation>(KV.observations(sessionId), currentId);
    expect(storedCurrent?.timestamp).toBe("2026-12-23T10:05:00.000Z");

    const res = await post("api::search", {
      query: "legacy index anchor current turn",
      limit: 1,
      format: "full",
      createdBefore: "2026-12-23T10:05:00.000Z",
    });
    expect(res.status_code).toBe(200);
    expect(resultIds(res.body)).toEqual([priorId]);
  });

  it("rejects excluded and post-cutoff records returned by graph authorization", async () => {
    const { post } = createHarness();
    const sessionId = "ses_graph_auth";
    const prior = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:00:00.000Z",
      data: { prompt: "graph auth older note" },
    });
    const current = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:05:00.000Z",
      data: { prompt: "graph auth current turn" },
    });
    const priorId = prior.body.observationId as string;
    const currentId = current.body.observationId as string;
    const read = async () => null;
    const decisions = new Map<string, boolean>();

    setHybridRanker(async (_query, _limit, _layer, authorizeGraph) => {
      const priorObs: CompressedObservation = {
        id: priorId,
        sessionId,
        timestamp: "2026-12-23T10:00:00.000Z",
        type: "conversation",
        title: "prompt_submit",
        facts: [],
        narrative: "graph auth older note",
        concepts: [],
        files: [],
        importance: 5,
      };
      const currentObs: CompressedObservation = {
        ...priorObs,
        id: currentId,
        timestamp: "2026-12-23T10:05:00.000Z",
        narrative: "graph auth current turn",
      };
      const out = [];
      for (const observation of [currentObs, priorObs]) {
        const allowed = Boolean(await authorizeGraph?.(observation, sessionId, read as never));
        decisions.set(observation.id, allowed);
        if (allowed) {
          out.push({ observation, sessionId, combinedScore: observation.id === currentId ? 2 : 1, layer: "observation" as const });
        }
      }
      return out;
    });

    const byId = await post("api::search", {
      query: "graph auth",
      limit: 5,
      excludeObservationIds: [currentId],
    });
    expect(Object.fromEntries(decisions)).toEqual({
      [currentId]: false,
      [priorId]: true,
    });
    expect(resultIds(byId.body)).toEqual([priorId]);

    decisions.clear();
    const byTime = await post("api::search", {
      query: "graph auth",
      limit: 5,
      createdBefore: "2026-12-23T10:05:00.000Z",
    });
    expect(Object.fromEntries(decisions)).toEqual({
      [currentId]: false,
      [priorId]: true,
    });
    expect(resultIds(byTime.body)).toEqual([priorId]);
  });

  it("validates excludeObservationIds and createdBefore at REST and function boundaries", async () => {
    const { sdk, post } = createHarness();

    for (const badIds of [null, "obs_1", 42, {}, [""], ["   "], [123]]) {
      const res = await post("api::search", { query: "test", excludeObservationIds: badIds });
      expect(res.status_code).toBe(400);
      expect(String(res.body.error)).toContain("excludeObservationIds");
      await expect(sdk.trigger("mem::search", { query: "test", excludeObservationIds: badIds })).rejects.toThrow("excludeObservationIds");
    }

    for (const badDate of [null, "", "   ", 123, "not-a-date", "2026-02-30T00:00:00Z"]) {
      const res = await post("api::search", { query: "test", createdBefore: badDate });
      expect(res.status_code).toBe(400);
      expect(String(res.body.error)).toContain("createdBefore");
      await expect(sdk.trigger("mem::search", { query: "test", createdBefore: badDate })).rejects.toThrow("createdBefore");
    }

    const empty = await post("api::search", { query: "test", excludeObservationIds: [] });
    expect(empty.status_code).toBe(200);
  });

  it("treats zone-less ISO timestamps consistently as UTC across index, graph, and post-load checks", async () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    expect(new Date("2026-12-23T10:05:00").getTimezoneOffset()).toBe(-330);
    const { post } = createHarness();
    const sessionId = "ses_zoneless_cutoff";

    const prior = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:00:00",
      data: { prompt: "zoneless boundary anchor earlier turn" },
    });
    const priorId = prior.body.observationId as string;

    const atBoundary = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:05:00",
      data: { prompt: "zoneless boundary anchor exact turn" },
    });
    const atBoundaryId = atBoundary.body.observationId as string;

    const offsetBoundary = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T19:05:00+09:00",
      data: { prompt: "zoneless boundary anchor offset equivalent" },
    });
    const offsetBoundaryId = offsetBoundary.body.observationId as string;

    const later = await post("api::observe", {
      hookType: "prompt_submit",
      sessionId,
      project: "repro",
      cwd: "/tmp/repro",
      timestamp: "2026-12-23T10:05:00.250",
      data: { prompt: "zoneless boundary anchor later turn" },
    });
    const laterId = later.body.observationId as string;

    // 1. Index prefilter path
    for (const createdBefore of ["2026-12-23T10:05:00", "2026-12-23t10:05:00z", "2026-12-23T19:05:00+09:00"]) {
      const res = await post("api::search", {
        query: "zoneless boundary anchor",
        limit: 5,
        format: "full",
        createdBefore,
      });
      expect(res.status_code).toBe(200);
      expect(resultIds(res.body)).toEqual([priorId]);
    }

    // 2. Graph authorization path
    const read = async () => null;
    const decisions = new Map<string, boolean>();
    setHybridRanker(async (_query, _limit, _layer, authorizeGraph) => {
      const base: CompressedObservation = {
        id: priorId,
        sessionId,
        timestamp: "2026-12-23T10:00:00",
        type: "conversation",
        title: "prompt_submit",
        facts: [],
        narrative: "zoneless boundary anchor",
        concepts: [],
        files: [],
        importance: 5,
      };
      const candidates: CompressedObservation[] = [
        { ...base, id: laterId, timestamp: "2026-12-23T10:05:00.250" },
        { ...base, id: offsetBoundaryId, timestamp: "2026-12-23T19:05:00+09:00" },
        { ...base, id: atBoundaryId, timestamp: "2026-12-23T10:05:00" },
        base,
      ];
      const out = [];
      for (const observation of candidates) {
        const allowed = Boolean(await authorizeGraph?.(observation, sessionId, read as never));
        decisions.set(observation.id, allowed);
        if (allowed) {
          out.push({ observation, sessionId, combinedScore: observation.id === priorId ? 1 : 2, layer: "observation" as const });
        }
      }
      return out;
    });
    const graphRes = await post("api::search", {
      query: "zoneless boundary anchor",
      limit: 5,
      format: "full",
      createdBefore: "2026-12-23T10:05:00",
    });
    expect(graphRes.status_code).toBe(200);
    expect(Object.fromEntries(decisions)).toEqual({
      [laterId]: false,
      [offsetBoundaryId]: false,
      [atBoundaryId]: false,
      [priorId]: true,
    });
    expect(resultIds(graphRes.body)).toEqual([priorId]);
    setHybridRanker(null);

    // 3. Authoritative post-load path (deserialized index entry without cached timestamp)
    const serialized = JSON.parse(getSearchIndex().serialize()) as {
      entries: Array<[string, Record<string, unknown>]>;
    };
    for (const [, entry] of serialized.entries) delete entry.timestamp;
    getSearchIndex().restoreFrom(SearchIndex.deserialize(JSON.stringify(serialized)));

    const postLoadRes = await post("api::search", {
      query: "zoneless boundary anchor",
      limit: 5,
      format: "full",
      createdBefore: "2026-12-23T10:05:00",
    });
    expect(postLoadRes.status_code).toBe(200);
    expect(resultIds(postLoadRes.body)).toEqual([priorId]);
  });
});
