import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceIndex } from "../src/functions/evidence.js";
import { registerWorkspaceFunction, workspaceRequest } from "../src/functions/workspace.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { SearchIndex } from "../src/state/search-index.js";
import type { WorkspaceRecord } from "../src/types.js";

const tokens = [0, 1, 2].map(() => randomBytes(32).toString("hex"));
const permissions = ["read", "write", "forget", "export"];
const credentials = tokens.map((token, i) => ({
  tokenSha256: createHash("sha256").update(token).digest("hex"), id: "p" + i,
}));
const trigger = vi.fn();
let directory: string;
let invoke: (input: any) => Promise<any>;
let store: Map<string, Map<string, any>>;
let auditUnavailable: boolean;

async function configure(allowed = ["read"]) {
  const principals = credentials.map((p, i) => ({
    ...p, grants: [{ team: "atlas", permissions: [permissions, allowed, []][i] }],
  }));
  const path = join(directory, "workspaces.json");
  await writeFile(path + ".tmp", JSON.stringify({ principals }));
  await rename(path + ".tmp", path);
}

function request(index: number, data: object, project = "demo") {
  return invoke(workspaceRequest("Bearer " + tokens[index], { project, ...data }));
}

const save = { op: "save", messages: [{ role: "user", content: "Use Quartz on Friday." }], eventId: "one" };
const search = { op: "search", query: "Quartz" };

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "am-access-"));
  vi.stubEnv("AGENTMEMORY_DATA_DIR", directory);
  store = new Map();
  auditUnavailable = false;
  const kv = {
    async get(scope: string, id: string) { return store.get(scope)?.get(id) ?? null; },
    async set(scope: string, id: string, record: unknown) {
      if (auditUnavailable && scope.startsWith("mem:audit:")) throw new Error("Audit storage unavailable");
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(id, record);
    },
    async list(scope: string) { return [...(store.get(scope)?.values() ?? [])]; },
  };
  trigger.mockReset();
  registerWorkspaceFunction({ trigger, registerFunction: (_: string, fn: typeof invoke) => { invoke = fn; } } as never, kv as never);
  await configure();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe("workspace authorization", () => {
  it("rejects forged identities, unknown fields and invalid requests before dispatch", () => {
    expect(workspaceRequest(undefined, search)).toBeUndefined();
    const auth = "Bearer " + tokens[0];
    for (const extra of [{ author: "p1" }, { agentId: "*" }, { project: "" }, { limit: 101 }, { team: "*" }]) {
      expect(workspaceRequest(auth, { project: "p", ...search, ...extra })).toBeNull();
    }
  });

  it("fails closed for unavailable, ambiguous, expired or replaced policy", async () => {
    const path = join(directory, "workspaces.json");
    await rm(path);
    expect((await request(0, search)).status_code).toBe(503);
    for (const principals of [[credentials[0], credentials[0]], [{ ...credentials[0], expiresAt: 1 }], [credentials[1]]]) {
      await writeFile(path, JSON.stringify({ principals }));
      expect([401, 503]).toContain((await request(0, search)).status_code);
    }
  });

  it("isolates project, private identity, explicit team and direct source lookups", async () => {
    const { id } = (await request(0, save)).body;
    expect((await request(0, search)).body.results).toHaveLength(1);
    expect((await request(1, search)).body.results).toEqual([]);
    expect((await request(0, search, "other")).body.results).toEqual([]);
    expect((await request(0, { ...search, team: "atlas" })).body.results).toEqual([]);
    expect((await request(1, { op: "get", id })).status_code).toBe(404);
    expect((await request(1, { op: "export" })).body.records).toEqual([]);
    expect((await request(1, { op: "forget", id })).status_code).toBe(404);
    expect((await request(2, { ...search, team: "atlas" })).status_code).toBe(403);
  });

  it("enforces separate team grants after cache hits, revocation and deletion", async () => {
    const team = "atlas";
    const { id } = (await request(0, { ...save, team })).body;
    expect((await request(1, { ...search, team })).body.results[0]).toMatchObject({ author: "p0", sourceId: id });
    expect((await request(1, { op: "get", team, id })).status_code).toBe(200);
    for (const data of [save, { op: "forget", id }, { op: "export" }]) {
      expect((await request(1, { ...data, team })).status_code).toBe(403);
    }
    await configure(["forget"]);
    expect((await request(1, { ...search, team })).status_code).toBe(403);
    expect((await request(1, { op: "forget", team, id })).status_code).toBe(200);
    expect((await request(0, { ...search, team })).body.results).toEqual([]);
    expect((await request(0, { ...save, team })).status_code).toBe(410);
    expect((await request(0, { op: "export", team })).body.records).toEqual([]);
  });

  it("acknowledges committed saves and tombstones during an audit outage but withholds exports", async () => {
    auditUnavailable = true;
    const saved = await request(0, save);
    expect(saved.status_code).toBe(201);
    const id = saved.body.id;
    expect((await request(0, save)).body).toEqual({ id, replay: true });
    expect((await request(0, search)).body.results).toHaveLength(1);
    await expect(request(0, { op: "export" })).rejects.toThrow("Audit storage unavailable");
    expect((await request(0, { op: "forget", id })).status_code).toBe(200);
    expect((await request(0, search)).body.results).toEqual([]);
    expect((await request(0, save)).status_code).toBe(410);
  });

  it("redacts JSON credentials before another team member reads or searches the batch", async () => {
    const secret = randomBytes(20).toString("hex");
    const content = JSON.stringify({ label: "billing", api_key: secret, nested: { password: 'x"y', access_token: secret } });
    const team = "atlas";
    const { id } = (await request(0, { ...save, team, messages: [{ role: "user", content }] })).body;
    const row = (await request(1, { op: "get", id, team })).body.record;
    expect(JSON.parse(row.messages[0].content)).toEqual({
      label: "billing", api_key: "[REDACTED_SECRET]",
      nested: { password: "[REDACTED_SECRET]", access_token: "[REDACTED_SECRET]" },
    });
    expect((await request(1, { ...search, query: secret, team })).body.results).toEqual([]);
    expect(JSON.stringify((await request(0, { op: "export", team })).body)).not.toContain(secret);
  });

  it("protects short auth and token values and compares retries after redaction", async () => {
    const team = "atlas";
    const batch = (auth: string, authMode: string) => ({
      ...save, team, messages: [{ role: "user", content: JSON.stringify({ auth, token: "Identifier", authMode, tokenKind: "Keyword" }) }],
    });
    const { id } = (await request(0, batch("oauth2", "oidc"))).body;
    const row = (await request(1, { op: "get", id, team })).body.record;
    expect(JSON.parse(row.messages[0].content)).toEqual({
      auth: "[REDACTED_SECRET]", token: "[REDACTED_SECRET]", authMode: "oidc", tokenKind: "Keyword",
    });
    expect((await request(1, { ...search, query: "oidc", team })).body.results).toHaveLength(1);
    expect((await request(0, batch("saml", "oidc"))).body).toEqual({ id, replay: true });
    expect((await request(0, batch("saml", "saml"))).status_code).toBe(409);
  });

  it("keeps adjacent team passages within the same writer's session", async () => {
    await configure(["read", "write"]);
    const shared = { op: "save", team: "atlas", session: "review" };
    await request(0, { ...shared, messages: [{ role: "user", content: "billing" }, { role: "assistant", content: "notes" }] });
    await request(1, { ...shared, messages: [{ role: "user", content: "deployment" }] });
    const { results } = (await request(0, { ...search, query: "notes", team: "atlas" })).body;
    expect(results).toMatchObject([
      { session: "review", author: "p0", content: "notes" },
      { session: "review", author: "p0", content: "billing", relation: "neighbor" },
    ]);
  });

  it("rechecks a grant after waiting behind a mutation", async () => {
    await request(0, { ...save, team: "atlas" });
    const scope = [...store.keys()][0];
    let queued!: Promise<any>;
    await withKeyedLock(scope, async () => {
      queued = request(1, { ...search, team: "atlas" });
      await configure([]);
    });
    expect((await queued).status_code).toBe(403);
  });

  it("commits one batch on simultaneous retries and rejects key reuse with changed content", async () => {
    const replies = await Promise.all(Array.from({ length: 12 }, () => request(0, save)));
    expect(replies.filter(r => r.status_code === 201)).toHaveLength(1);
    expect(new Set(replies.map(r => r.body.id)).size).toBe(1);
    expect((await request(0, { ...save, session: "different" })).status_code).toBe(409);
    const more = await request(0, { ...save, eventId: "two", messages: [{ role: "user", content: "Quartz <private>raw</private>" }] });
    expect((await request(0, { op: "get", id: more.body.id })).body.record.messages[0].content).toBe("Quartz [REDACTED]");
    expect((await request(0, search)).body.results).toHaveLength(2);
  });
});

describe("workspace hybrid retrieval", () => {
  const hybrid = { op: "search", ranking: "hybrid", query: "bicycle" };
  const data = { ...save, messages: ["Bicycle manuals", "Cycling routes"].map(content => ({ role: "user", content })) };
  const embed = ({ payload }: { payload: { texts: string[] } }) => ({
    model: "test", vectors: payload.texts.map(t => t === "Bicycle manuals" ? [0, 3] : [2, 0]),
  });

  it("keeps embedding opt-in, applies the limit after ranking and preserves source coordinates", async () => {
    const { id } = (await request(0, data)).body;
    expect((await request(0, { ...search, query: "bicycle" })).body.results[0].message).toBe(0);
    expect(trigger).not.toHaveBeenCalled();
    trigger.mockImplementation(embed);
    const result = await request(0, { ...hybrid, limit: 1 });
    expect(result.body.results).toEqual([expect.objectContaining({
      sourceId: id, content: "Cycling routes", start: 0, end: 14, message: 1, similarity: 1,
    })]);
    expect(trigger.mock.calls.map(([args]) => args.payload.texts)).toEqual([
      ["bicycle"], ["Bicycle manuals", "Cycling routes"],
    ]);
    await request(0, hybrid);
    expect(trigger).toHaveBeenCalledTimes(3);
    expect((await request(1, hybrid)).body.results).toEqual([]);
    await request(0, { op: "forget", id });
    expect((await request(0, hybrid)).body.results).toEqual([]);
    expect(trigger).toHaveBeenCalledTimes(3);
  });

  it("uses nearby conversation evidence without propagating support or crossing filters", async () => {
    const messages = [
      { role: "user", content: "unrelated" },
      { role: "user", content: "route" },
      { role: "assistant", content: "yes" },
      { role: "user", content: "later" },
      { role: "assistant", content: "other" },
    ];
    await request(0, { ...data, messages });
    await request(0, { ...data, eventId: "two", messages: [{ role: "assistant", content: "elsewhere" }] });
    trigger.mockImplementation(({ payload }) => ({
      model: "fixture", vectors: payload.texts.map((t: string) => ["bicycle", "route"].includes(t) ? [1, 0] : [0, 1]),
    }));
    const direct = (await request(0, { ...hybrid, expand: false })).body.results;
    expect(direct.find((p: any) => p.content === "yes").score).toBe(0);
    const hits = (await request(0, hybrid)).body.results;
    expect(hits.filter((p: any) => p.score > 0).map((p: any) => p.content)).toEqual(["route", "yes"]);
    const filtered = (await request(0, { ...hybrid, exclude: [hits[0].id] })).body.results;
    expect(filtered.every((p: any) => p.score === 0)).toBe(true);
  });

  it("bounds cold inference on long transcripts and applies the scope before that budget", async () => {
    const messages = Array.from({ length: 180 }, (_, i) => ({
      role: "user", content: "bicycle " + i + " " + "x".repeat(850),
    }));
    await request(0, { ...data, messages, session: "archive" });
    await request(0, { ...data, eventId: "small", session: "recent" });
    trigger.mockImplementation(embed);
    const reply = await request(0, { ...hybrid, limit: 100 });
    expect(reply.body.results).toHaveLength(100);
    expect(trigger.mock.calls.flatMap(([args]) => args.payload.texts)).toHaveLength(101);
    const recent = await request(0, { ...hybrid, session: "recent" });
    expect(recent.body.results[0].content).toBe("Cycling routes");
  });

  it("bounds the embedding after redaction and keeps the full query for lexical search", async () => {
    await request(0, save);
    trigger.mockImplementation(embed);
    const url = "https://a:b@host ";
    const scrubbed = "https://[REDACTED_SECRET]@host ";
    for (const [query, expected] of [
      [url.repeat(131) + "Quartz", scrubbed.repeat(131) + "Quartz"],
      [url.repeat(132) + "Quartz", scrubbed.repeat(132) + "Quar"],
      [url.repeat(132) + "abc\u{1F600}", scrubbed.repeat(132) + "abc"],
    ]) {
      trigger.mockClear();
      expect((await request(0, { ...hybrid, query })).status_code).toBe(200);
      expect(trigger.mock.calls[0][0].payload.texts).toEqual([expected]);
    }
    trigger.mockClear();
    const lexical = await request(0, { ...search, query: url.repeat(132) + "Quartz" });
    expect(lexical.body.results[0].content).toBe(save.messages[0].content);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("scrubs input and checks the grant again after an embedding call", async () => {
    await request(0, { ...data, team: "atlas" });
    trigger.mockImplementation(async args => {
      await configure([]);
      return embed(args);
    });
    const result = await request(1, { ...hybrid, team: "atlas", query: "bike <private>hidden</private>" });
    expect(result.status_code).toBe(403);
    expect(JSON.stringify(trigger.mock.calls)).not.toContain("hidden");
    expect((await request(2, { ...hybrid, team: "atlas" })).status_code).toBe(403);
  });

  it("fails closed on missing, malformed, partial and incompatible embedding batches", async () => {
    await request(0, data);
    for (const vectors of [[], [[0, 0]], [[NaN]], [[1, 0], [0, 1]], [[1], [1, 2]]]) {
      trigger.mockResolvedValue({ model: "test", vectors });
      expect((await request(0, hybrid)).status_code).toBe(503);
    }
    trigger.mockResolvedValueOnce({ model: "other", vectors: [[1]] }).mockImplementation(embed);
    expect((await request(0, hybrid)).status_code).toBe(503);
    trigger.mockRejectedValueOnce(new Error("private worker error"));
    const failed = await request(0, hybrid);
    expect(failed.status_code).toBe(503);
    expect(JSON.stringify(failed)).not.toContain("private worker error");
    expect((await request(0, hybrid)).body.results).toHaveLength(2);
  });

  it("sends bounded batches, refreshes on model changes and keeps the lexical fallback independent", async () => {
    await request(0, { ...data, messages: Array.from({ length: 67 }, (_, i) => ({ role: "user", content: "Gear " + i })) });
    trigger.mockImplementation(embed);
    const first = await request(0, hybrid);
    expect(first.body.results).toHaveLength(10);
    expect(trigger.mock.calls.map(([args]) => args.payload.texts.length)).toEqual([1, 32, 32, 3]);
    trigger.mockImplementation(args => ({ ...embed(args), model: "updated" }));
    expect((await request(0, hybrid)).body.results).toEqual(first.body.results);
    expect(trigger).toHaveBeenCalledTimes(8);
    expect((await request(0, { ...hybrid, ranking: "lexical" })).body.results).toEqual([]);
  });

  it("evicts only enough cached passages to stay at capacity without changing hybrid results", async () => {
    for (const [session, count, timestamp] of [["a", 512, 1], ["b", 512, 2], ["new", 1, 1]] as const) {
      const messages = Array.from({ length: count }, (_, i) => ({
        role: "user", content: `Bicycle ${session} ${i}`, timestamp,
      }));
      expect((await request(0, { op: "save", eventId: session, session, messages })).status_code).toBe(201);
    }
    trigger.mockImplementation(embed);
    const a = { ...hybrid, session: "a" };
    const b = { ...hybrid, session: "b" };
    const withNew = { ...hybrid, from: 1, until: 2 };
    const coldA = await request(0, a);
    const coldB = await request(0, b);
    expect(coldA.body.results).toHaveLength(10);
    expect(coldB.body.results).toHaveLength(10);

    trigger.mockClear();
    expect(await request(0, a)).toEqual(coldA);
    expect(trigger.mock.calls.map(([args]) => args.payload.texts)).toEqual([["bicycle"]]);

    trigger.mockClear();
    const first = await request(0, withNew);
    expect(first.status_code).toBe(200);
    expect(trigger.mock.calls.map(([args]) => args.payload.texts)).toEqual([["bicycle"], ["Bicycle new 0"]]);

    trigger.mockClear();
    expect(await request(0, withNew)).toEqual(first);
    expect(await request(0, a)).toEqual(coldA);
    expect(trigger.mock.calls.map(([args]) => args.payload.texts)).toEqual([["bicycle"], ["bicycle"]]);

    trigger.mockClear();
    expect(await request(0, b)).toEqual(coldB);
    expect(trigger.mock.calls.map(([args]) => args.payload.texts.length)).toEqual([1, 1]);
  });
});

describe("workspace history", () => {
  it("keeps exports current after an empty search and drops cached evidence on correction and deletion", async () => {
    const query = { ...search, groupBy: "session" };
    expect((await request(0, query)).body.indexedSessions).toBe(0);
    const { id } = (await request(0, save)).body;
    expect((await request(0, query)).body.results[0].sourceId).toBe(id);
    expect((await request(0, { op: "export" })).body.records).toMatchObject([{ id }]);
    const correction = await request(0, { ...save, eventId: "fix", supersedes: id,
      messages: [{ role: "user", content: "Use basalt." }] });
    expect(correction.status_code).toBe(201);
    expect((await request(0, query)).body.results).toEqual([]);
    expect((await request(0, { op: "forget", id: correction.body.id })).status_code).toBe(200);
    expect((await request(0, query)).body.indexedSessions).toBe(0);
  });

  const message = (content: string, timestamp?: number) => ({ content, timestamp, role: "user" });
  const team = "atlas";

  it("finds a scrubbed summary and follows a correction without changing the original source", async () => {
    const first = await request(0, { ...save, team, summary: "Delivery <private>hidden</private>" });
    const id = first.body.id;
    const hit = (await request(1, { op: "search", team, query: "Delivery" })).body.results[0];
    expect(hit).toMatchObject({ sourceId: id, summary: "Delivery [REDACTED]", content: save.messages[0].content });
    const correction = { ...save, team, supersedes: id, eventId: "correction", messages: [message("Use Topaz on Monday.")] };
    await configure(["read", "write"]);
    expect((await request(1, correction)).status_code).toBe(403);
    expect((await request(0, { ...correction, team: undefined })).status_code).toBe(404);
    const race = await Promise.all(["a", "b"].map(eventId => request(0, { ...correction, eventId })));
    expect(race.map(r => r.status_code).sort()).toEqual([201, 409]);
    const winner = race.findIndex(r => r.status_code === 201);
    const retry = { ...correction, eventId: ["a", "b"][winner] };
    const next = race[winner].body.id;
    expect((await request(0, retry)).body).toEqual({ id: next, replay: true });
    expect((await request(0, { ...retry, summary: "changed" })).status_code).toBe(409);
    expect((await request(1, { ...search, team })).body.results).toEqual([]);
    expect((await request(1, { op: "get", team, id })).body).toMatchObject({
      supersededBy: next, record: { messages: save.messages },
    });
    expect((await request(1, { op: "get", team, id, window: { message: 0 } })).status_code).toBe(409);
    expect((await request(1, { op: "get", team, id: next })).body.record.supersedes).toBe(id);
    expect((await request(0, { op: "forget", team, id: next })).status_code).toBe(200);
    expect((await request(0, retry)).status_code).toBe(410);
    expect((await request(0, { ...search, team })).body.results).toEqual([]);
    const records = (await request(0, { op: "export", team })).body.records;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id, supersededBy: next });
    expect(JSON.stringify([...store.values()][0].get(next))).not.toContain("Topaz");
  });

  it("opens an exact window across batches without crossing a session or reading forgotten passages", async ({ onTestFinished }) => {
    // Equal creation times are ordered by random record ID, not insertion order.
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1), toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const saveBatch = (session: string, ...lines: string[]) => request(0, {
      op: "save", session, messages: lines.map(line => message(line)),
    });
    const first = (await saveBatch("blue", "First", "Quartz")).body.id;
    await saveBatch("other", "Not in the window");
    vi.setSystemTime(Date.now() + 1);
    const last = (await saveBatch("blue", "Third", "Fourth")).body.id;
    const read = { op: "get", id: first, window: { message: 1, before: 0, after: 1 } };
    const result = (await request(0, read)).body.window;
    expect(result.passages.map((p: any) => p.content)).toEqual(["Quartz", "Third"]);
    expect(result).toMatchObject({ hasBefore: true, hasAfter: true, anchor: first + ".1.0" });
    expect((await request(0, { ...read, window: { message: 1, start: 1 } })).status_code).toBe(404);
    expect((await request(1, read)).status_code).toBe(404);
    await request(0, { op: "forget", id: last });
    expect((await request(0, read)).body.window.passages).toHaveLength(1);
    await request(0, { op: "forget", id: first });
    expect((await request(0, read)).status_code).toBe(404);
  });

  it("accepts offsets from passages that grow during redaction", async () => {
    const content = "https://a:b@host ".repeat(7000) + "Quartz";
    expect(content.length).toBeLessThan(128_000);
    const { id } = (await request(0, { ...save, messages: [message(content)] })).body;
    const [hit] = (await request(0, { ...search, expand: false })).body.results;
    expect(hit.start).toBeGreaterThan(128_000);
    const value = workspaceRequest("Bearer " + tokens[0], {
      op: "get", id, project: "demo", window: { message: hit.message, start: hit.start },
    });
    expect(value).toBeTruthy();
    expect((await invoke(value)).body.window.anchor).toBe(hit.id);
  });

  it("filters before ranking, expansion and embedding, including time zero and missing dates", async () => {
    await request(0, { op: "save", session: "a", messages: [
      message("Quartz undated"), message("Quartz release Zephyr", 0), message("Quartz private", 100),
    ] });
    await request(0, { op: "save", session: "b", messages: Array.from({ length: 50 }, () => message("Quartz Zephyr", 1)) });
    const filter = { ...search, session: "a", from: 0, until: 100, limit: 1 };
    const matches = (await request(0, filter)).body.results;
    expect(matches).toHaveLength(1);
    expect(matches[0].message).toBe(1);
    expect((await request(0, { ...filter, exclude: [matches[0].id] })).body.results).toHaveLength(0);
    trigger.mockImplementation(({ payload }) => ({ model: "unit", vectors: payload.texts.map(() => [1]) }));
    const semantic = await request(0, { ...filter, ranking: "hybrid", limit: 50 });
    expect(semantic.body.results).toHaveLength(1);
    expect(trigger.mock.calls[1][0].payload.texts).toEqual(["Quartz release Zephyr"]);
    expect((await request(0, { ...filter, from: 100, until: 200 })).body.results[0].message).toBe(2);
  });

  it("finds separate sessions even when one has more matches than the search limit", async () => {
    await request(0, { op: "save", session: "busy", messages: Array.from({ length: 205 }, () => message("Quartz", 5)) });
    const second = await request(0, { op: "save", session: "quiet", messages: [message("Quartz planning notes", 20)] });
    const grouped = { ...search, limit: 2, groupBy: "session" };
    expect((await request(0, { ...search, limit: 2 })).body.results.map((p: any) => p.session)).toEqual(["busy", "busy"]);
    const hits = (await request(0, grouped)).body.results;
    expect(hits.map((p: any) => p.session).sort()).toEqual(["busy", "quiet"]);
    expect(hits[0].score).toBeGreaterThanOrEqual(hits[1].score);
    const quiet = hits.find((p: any) => p.session === "quiet");
    expect(quiet.sourceId).toBe(second.body.id);
    expect((await request(0, { ...grouped, from: 10 })).body.results.map((p: any) => p.id)).toEqual([quiet.id]);
    expect((await request(0, { ...grouped, exclude: [quiet.id] })).body.results).toHaveLength(1);
    trigger.mockImplementation(({ payload }) => ({ model: "unit", vectors: payload.texts.map(() => [1]) }));
    const hybrid = (await request(0, { ...grouped, ranking: "hybrid" })).body.results;
    expect(hybrid.map((p: any) => p.session).sort()).toEqual(["busy", "quiet"]);
    await request(0, { op: "forget", id: second.body.id });
    expect((await request(0, grouped)).body.results.map((p: any) => p.session)).toEqual(["busy"]);
  });

  it("keeps writers with the same team session label separate in groups and windows", async () => {
    await configure(["read", "write"]);
    const shared = { ...save, team, session: "review" };
    const first = (await request(0, shared)).body.id;
    await request(1, shared);
    const grouped = { ...search, team, session: "review", groupBy: "session" };
    trigger.mockImplementation(({ payload }) => ({ model: "fixture", vectors: payload.texts.map(() => [1]) }));
    for (const ranking of ["lexical", "hybrid"]) {
      const hits = (await request(0, { ...grouped, ranking })).body.results;
      expect(hits.map((hit: any) => hit.author).sort()).toEqual(["p0", "p1"]);
    }
    const read = { op: "get", team, id: first, window: { message: 0, before: 2, after: 2 } };
    expect((await request(0, read)).body.window.passages).toMatchObject([{ author: "p0", session: "review" }]);
  });

  it("keeps time and exclusion filters out of the reusable whole-session index", async () => {
    await request(0, { op: "save", session: "red", messages: [message("Quartz", 0), message("Sapphire", 1)] });
    await request(0, { op: "save", session: "blue", messages: [message("Quartz", 0)] });
    const grouped = { ...search, query: "Quartz Sapphire", groupBy: "session", expand: false };
    const original = (await request(0, grouped)).body.results;
    const sapphire = (await request(0, { ...search, query: "Sapphire", expand: false })).body.results[0];
    const early = (await request(0, { ...grouped, until: 1 })).body.results;
    expect(early).toHaveLength(2);
    expect(early.every((p: any) => p.content === "Quartz")).toBe(true);
    expect((await request(0, { ...grouped, exclude: [sapphire.id] })).body.results).toEqual(early);
    expect((await request(0, grouped)).body.results).toEqual(original);
    expect(original[0].content).toBe("Sapphire");
  });

  it("bounds follow-up requests before dispatch", () => {
    for (const body of [
      { ...search, groupBy: "author" }, { ...search, from: 4, until: 4 }, { ...search, exclude: Array(101).fill("a") },
      { op: "get", id: "a", window: { message: 1, before: 11 } }, { ...save, summary: " " },
    ]) expect(workspaceRequest("Bearer " + tokens[0], { project: "demo", ...body })).toBeNull();
  });
});

describe("scheduled workspace jobs", () => {
  const schedule = { op: "schedule", eventId: "weekly", content: "Review <private>raw</private>",
    runAt: 2_000, expiresAt: 10_000 };
  const claim = { op: "claim", leaseSeconds: 1 };
  const now = (value: number) => vi.spyOn(Date, "now").mockReturnValue(value);
  beforeEach(() => { now(1_000); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("rejects impossible windows and will never deliver a future or expired job", async () => {
    expect((await request(0, { ...schedule, expiresAt: 2_000 })).status_code).toBe(400);
    const { id } = (await request(0, schedule)).body;
    expect((await request(0, claim)).body.job).toBeNull();
    expect((await request(0, { op: "status", id })).body.state).toBe("scheduled");
    now(10_000);
    expect((await request(0, claim)).body.job).toBeNull();
    expect((await request(0, { op: "status", id })).body.state).toBe("expired");
    expect((await request(0, schedule)).body.state).toBe("expired");
    expect((await request(0, { ...schedule, expiresAt: 99_000 })).status_code).toBe(409);
  });

  it("allows one claimant, then reissues a lost lease with a new receipt", async () => {
    const created = await Promise.all(Array.from({ length: 5 }, () => request(0, schedule)));
    expect(created.filter(r => r.status_code === 201)).toHaveLength(1);
    now(2_000);
    const claims = await Promise.all(Array.from({ length: 10 }, () => request(0, claim)));
    const leased = claims.map(r => r.body.job).filter(Boolean);
    expect(leased).toHaveLength(1);
    const { id, receipt } = leased[0];
    expect(leased[0].content).toBe("Review [REDACTED]");
    expect((await request(1, claim)).body.job).toBeNull();
    const ack = { op: "ack", id, receipt, revision: 1, step: 0 };
    now(3_000);
    expect((await request(0, ack)).status_code).toBe(409);
    const next = (await request(0, claim)).body.job;
    expect(next.attempt).toBe(2);
    expect(next.receipt).not.toEqual(receipt);
    expect((await request(0, ack)).status_code).toBe(409);
    expect((await request(0, { ...ack, receipt: next.receipt })).body.state).toBe("completed");
    expect((await request(0, { ...ack, receipt: next.receipt })).body.replay).toBe(true);
    expect((await request(0, claim)).body.job).toBeNull();
    expect((await request(0, { op: "cancel", id })).status_code).toBe(409);
  });

  it("returns committed receipts and checkpoints when the audit sink fails", async () => {
    const get = store.get.bind(store);
    let failures = 0;
    vi.spyOn(store, "get").mockImplementation(scope => {
      if (scope.startsWith("mem:audit:")) {
        failures++;
        throw new Error("audit unavailable");
      }
      return get(scope);
    });
    await request(0, schedule);
    now(2_000);
    const { id, receipt } = (await request(0, claim)).body.job;
    expect(receipt).toBeTruthy();
    expect((await request(0, claim)).body.job).toBeNull();
    const checkpoint = { op: "checkpoint", id, receipt, revision: 1, step: 0, progress: "Done", next: "Verify", checks: [] };
    expect((await request(0, checkpoint)).body.step).toBe(1);
    expect((await request(0, { op: "check", id, receipt })).body.job.checkpoint.step).toBe(1);
    expect(failures).toBe(3);
  });

  it("checks and renews a lease while recall is reading the same project", async () => {
    await request(0, schedule);
    now(2_000);
    const { id, receipt } = (await request(0, claim)).body.job;
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const list = vi.spyOn(await import("../src/state/kv.js"), "collectAll").mockImplementationOnce(async () => {
      await paused;
      return [];
    });
    const reading = request(0, search);
    try {
      await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
      const operations = Promise.all([request(0, { op: "check", id, receipt }),
        request(0, { op: "renew", id, receipt, revision: 1, leaseSeconds: 2 })]);
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("lease blocked by recall")), 1500);
      });
      const [checked, renewed] = await Promise.race([operations, timeout]).finally(() => clearTimeout(timer));
      expect(checked.status_code).toBe(200);
      expect(renewed.body.leaseUntil).toBe(4_000);
    } finally {
      resume();
      await reading;
    }
  });

  it("rechecks team permissions after waiting for the queue lock", async () => {
    const team = "atlas";
    await configure(["schedule", "run"]);
    await request(1, { ...schedule, team });
    now(2_000);
    const scope = [...store.keys()].find(key => key.endsWith(":jobs"))!;
    let queued!: Promise<any>;
    await withKeyedLock(scope, async () => {
      const lock = vi.spyOn(await import("../src/state/keyed-mutex.js"), "withKeyedLock");
      queued = request(1, { ...claim, team });
      await vi.waitFor(() => expect(lock).toHaveBeenCalledWith(scope, expect.any(Function)));
      await configure([]);
    });
    expect((await queued).status_code).toBe(403);
    await configure(["run"]);
    expect((await request(1, { ...claim, team })).body.job.attempt).toBe(1);
  });

  it.each(["ack", "cancel"])("retains the last step without checkpoint content after %s", async op => {
    await request(0, schedule);
    now(2_000);
    const { id, receipt } = (await request(0, claim)).body.job;
    await request(0, { op: "steer", id, revision: 1, content: "Review again" });
    const checkpoint = { op: "checkpoint", id, receipt, revision: 2, step: 0, progress: "Done", next: "Verify", checks: [] };
    expect((await request(0, checkpoint)).body.step).toBe(1);
    const ack = { op: "ack", id, receipt, revision: 2, step: 1 };
    expect((await request(0, op === "ack" ? ack : { op, id })).status_code).toBe(200);
    expect((await request(0, { op: "status", id })).body.step).toBe(1);
    const stored = [...store.values()].find(rows => rows.has(id))!.get(id);
    expect(stored).not.toHaveProperty("checkpoint");
    expect(stored).not.toHaveProperty("content");
    if (op === "ack") {
      now(12_000);
      expect((await request(0, ack)).body.replay).toBe(true);
      expect((await request(0, { ...ack, revision: 1 })).status_code).toBe(409);
      expect((await request(0, { ...ack, step: 0 })).status_code).toBe(409);
    }
  });

  it("bounds renewals by the original deadline and invalidates cancelled receipts", async () => {
    await request(0, schedule);
    now(3_000);
    const { id, receipt } = (await request(0, claim)).body.job;
    const renew = { op: "renew", id, receipt, revision: 1, leaseSeconds: 20 };
    expect((await request(0, renew)).body.leaseUntil).toBe(10_000);
    expect((await request(0, { op: "cancel", id })).body.state).toBe("cancelled");
    expect((await request(0, renew)).status_code).toBe(409);
    expect((await request(0, { op: "check", id, receipt })).status_code).toBe(409);
    expect((await request(0, schedule)).body.state).toBe("cancelled");
    expect((await request(0, claim)).body.job).toBeNull();
    expect((await request(0, { op: "export" })).body.records).toEqual([]);
  });

  it("preserves the last verified step and blocks stale writes after steering", async () => {
    await request(0, { ...schedule, requirements: ["tests"] });
    now(2_001);
    const { id, receipt } = (await request(0, claim)).body.job;
    const checkpoint = { op: "checkpoint", id, receipt, revision: 1, step: 0,
      progress: "Updated parser", next: "Check smoke", checks: [{ name: "tests", passed: true, evidence: "ok" }] };
    const ack = { op: "ack", id, receipt, revision: 1, step: 0 };
    expect((await request(0, ack)).status_code).toBe(409);
    expect((await request(0, checkpoint)).body.step).toBe(1);
    expect((await request(0, checkpoint)).status_code).toBe(409);
    const steer = { op: "steer", id, revision: 1, content: "Verify smoke", requirements: ["smoke"] };
    expect((await request(0, steer)).body).toMatchObject({ revision: 2, expiresAt: 10_000 });
    expect((await request(0, steer)).status_code).toBe(409);
    expect((await request(0, { ...ack, step: 1 })).status_code).toBe(409);
    expect((await request(0, { ...ack, step: 1, revision: 2 })).status_code).toBe(409);
    const current = (await request(0, { op: "check", id, receipt })).body.job;
    expect(current).toMatchObject({ content: "Verify smoke", revision: 2, checkpoint: { step: 1, revision: 1 } });
    expect((await request(0, { ...checkpoint, revision: 2, step: 1 })).body.step).toBe(2);
    expect((await request(0, { ...ack, revision: 2, step: 2 })).status_code).toBe(409);
    const retry = { ...checkpoint, revision: 2, step: 2, checks: [{ name: "smoke", passed: false, evidence: "exit 1" }] };
    expect((await request(0, retry)).body.step).toBe(3);
    expect((await request(0, { ...ack, revision: 2, step: 3 })).status_code).toBe(409);
    now(10_000);
    expect((await request(0, { op: "check", id, receipt })).status_code).toBe(409);
  });

  it("denies malformed receipts, arbitrary schedules and duplicated checks", () => {
    const auth = "Bearer " + tokens[0];
    const id = "job_" + "a".repeat(64);
    expect(workspaceRequest(auth, { project: "p", op: "claim", leaseSeconds: 0 })).toBeNull();
    expect(workspaceRequest(auth, { project: "p", op: "check", id, receipt: "not-a-receipt" })).toBeNull();
    expect(workspaceRequest(auth, { project: "p", ...schedule, requirements: ["smoke", "smoke"] })).toBeNull();
    expect(workspaceRequest(auth, { project: "p", ...schedule, execute: true })).toBeNull();
  });
});

describe("source-linked passages", () => {
  function record(id: string, ...texts: string[]): WorkspaceRecord {
    return { id, session: id, author: "builder", fingerprint: id, createdAt: "2026-04-10T00:00:00Z",
      messages: texts.map(content => ({ content, role: "user", timestamp: 0 })) };
  }

  it("matches conversation only in workspace content while keeping observation types searchable", () => {
    const index = new EvidenceIndex([record("a", "billing"), record("b", "the conversation was useful")]);
    expect(index.search("conversation", 10, false).map(hit => hit.sourceId)).toEqual(["b"]);
    const observations = new SearchIndex();
    observations.add({ id: "obs", sessionId: "s", title: "", narrative: "billing", type: "conversation",
      timestamp: "", facts: [], files: [], concepts: [], importance: 5 });
    expect(observations.search("conversation")).toMatchObject([{ obsId: "obs" }]);
  });

  it("keeps a searchable identifier intact at the hard passage boundary", () => {
    const term = "verifyInvoiceSignature";
    const text = "x".repeat(890) + ":" + term + ";end";
    const hits = new EvidenceIndex([record("log", text)]).search(term, 2, false);
    expect(hits).toHaveLength(1);
    expect(hits[0].content).toContain(term);
    expect(text.slice(hits[0].start, hits[0].end)).toBe(hits[0].content);
  });

  it("still advances past an unpaired surrogate before an oversized identifier", () => {
    const text = "\ud800" + "z".repeat(905) + " finalprobe";
    const hits = new EvidenceIndex([record("log", text)]).search("finalprobe", 1, false);
    expect(hits[0].content).toContain("finalprobe");
  });

  it("links a leading name and considers exact references before prefix matches fill the limit", () => {
    const seed = record("a", "Zephyr handles billing");
    const loose = Array.from({ length: 8 }, (_, i) => record("b" + i, "Zephyrous"));
    const exact = record("z", "zephyr expires Friday");
    const hits = new EvidenceIndex([seed, ...loose, exact]).search("billing", 10);
    expect(hits.map(hit => hit.sourceId)).toEqual(["a", "z"]);
    expect(hits[1].relation).toBe("reference");
  });

  it.each([
    ["Zephyr billing rollout. Zephyr handles invoices.", "Zephyr expires Friday."],
    ["We use Zephyr for billing. Zephyr handles invoices.", "Zephyr rollout notes."],
    ["Hardware notes. CAN handles billing telemetry.", "CAN runs at 500 kbit/s."],
    ["Zephyr handles billing.", "Zephyr had an outage Friday."],
    ["Zephyr handles billing.", "Zephyr went offline Friday."],
    ["Release plan:\n`Zephyr` billing rollout", "`Zephyr` migration guide"],
    ["`resolver` handles billing", "`resolver` configuration"],
    ["`buildTask` handles billing", "Run buildTask from the CLI."],
    ["`Stripe` handles billing.", "Stripe went offline Friday."],
    ["Use `stripe` for `Stripe` billing.", "Stripe went offline Friday."],
    ["Use `Stripe` for `stripe` billing.", "Stripe went offline Friday."],
    ["`Order` handles billing.", "Order can focus on refunds."],
    ["`Atlas` handles billing.", "Atlas can alias account IDs."],
    ["`Atlas` handles billing.", "Atlas can bias the results."],
  ])("keeps corroborated references from %s to %s", (source, supporting) => {
    const index = new EvidenceIndex([record("a", source), record("b", supporting)]);
    expect(index.search("billing", 3)[1]).toMatchObject({ sourceId: "b", relation: "reference" });
  });

  it.each([
    ["CAN handles billing telemetry.", "You can wait.", "CAN runs at 500 kbit/s."],
    ["`use` handles billing.", "We use the shared office.", "`use` documentation."],
    ["`build` handles billing.", "We build garden furniture.", "`build` documentation."],
    ["`Build` handles billing.", "Build garden furniture.", "`Build` configuration."],
    ["`Build` handles billing.", "Build assets before shipping.", "`Build` configuration."],
    ["`Stripe` handles billing.", "stripe went offline.", "Stripe went offline Friday."],
    ["`Order` handles billing.", "Order can openers for the office.", "Order can process refunds."],
    ["`Order` manages billing.", "Order can lids for the kitchen.", "Order can process refunds."],
  ])("keeps prose out of reference slots for %s", (source, prose, supporting) => {
    const unrelated = Array.from({ length: 8 }, (_, i) => record("b" + i, prose));
    const index = new EvidenceIndex([record("a", source), ...unrelated, record("z", supporting)]);
    expect(index.search("billing", 2).map(hit => hit.sourceId)).toEqual(["a", "z"]);
    expect(index.search("billing", 10)).toHaveLength(2);
  });

  it.each([
    ["She had fixed billing.", "She had spare laptops."],
    ["There could be billing errors.", "There could be spare laptops."],
  ])("does not infer a shared entity from %s", (source, unrelated) => {
    const index = new EvidenceIndex([record("a", source), record("b", unrelated)]);
    expect(index.search("billing", 10).map(hit => hit.sourceId)).toEqual(["a"]);
  });

  it("does not treat sentence-opening commands as names", () => {
    for (const action of ["Deploy", "Review", "Archive"]) {
      const seed = record("a", action + " billing to production.");
      const index = new EvidenceIndex([seed, record("b", "We " + action.toLowerCase() + " the marketing site."), record("c", action + " marketing today.")]);
      expect(index.search("billing", 10).map(hit => hit.sourceId)).toEqual(["a"]);
    }
  });

  it("keeps leading code identifiers and corroborated names as references", () => {
    for (const name of ["runChecks", "JOB_17", "API", "Zephyr"]) {
      const seed = record("a", name + " billing rollout");
      const hits = new EvidenceIndex([seed, record("b", "We use " + name + " daily.")]).search("billing", 10);
      expect(hits[1]).toMatchObject({ sourceId: "b", relation: "reference" });
    }
  });

  it("does not label an identifier prefix or a shared sentence opener as a reference", () => {
    const seed = record("a", "Use React for billing");
    const index = new EvidenceIndex([seed, record("b", "Reactive design"), record("c", "Use another tool")]);
    expect(index.search("billing", 10)).toHaveLength(1);
  });

  it("matches a cold rebuild after incremental imports and declines reordered or dependent writes", () => {
    const live = new EvidenceIndex([]);
    const grouped = { groupBy: "session" } as const;
    expect(live.search("anything", 1, false, grouped)).toEqual([]);
    const rows = [record("a", "Quartz", "Launch Friday"), record("b", "Quartz launch Friday"),
      { ...record("c", "On Friday"), summary: "Quartz" },
      { ...record("ca", "Quartz forecast"), author: "other", session: "a" }];
    for (const row of rows) expect(live.append(row)).toBe(true);
    expect(live.indexedSessions).toBe(4);
    const cold = new EvidenceIndex([...rows].reverse());
    for (const filters of [{}, grouped, { ...grouped, exclude: ["b.0.0"] }]) {
      expect(live.search("Quartz Friday", 5, true, filters)).toEqual(cold.search("Quartz Friday", 5, true, filters));
    }
    expect(live.append(record("aa", "stale"))).toBe(false);
    expect(live.append({ ...record("d", "stale"), session: "a" })).toBe(false);
    expect(live.append({ ...record("e", "stale"), supersedes: "a" })).toBe(false);
    expect(live.search("stale", 5)).toEqual([]);
  });

  it("connects distinct sessions using a name and preserves the supporting date", () => {
    const index = new EvidenceIndex([record("a", "Use Zephyr for billing."), record("b", "Zephyr paused on Friday.")]);
    expect(index.search("billing", 3, false)).toHaveLength(1);
    const hits = index.search("billing", 3);
    expect(hits[1]).toMatchObject({ via: hits[0].id, relation: "reference", sourceId: "b", date: "1970-01-01T00:00:00.000Z" });
    expect(index.search("absent", 4)).toEqual([]);
  });

  it("retrieves noncontiguous evidence with exact offsets even around surrogate pairs", () => {
    const text = "Quartz " + "x".repeat(892) + "\u{1f600}" + " other ".repeat(500) + "delivery";
    const index = new EvidenceIndex([record("a", text)]);
    const hits = index.search("Quartz delivery", 4);
    expect(hits.some(h => h.content.includes("Quartz"))).toBe(true);
    expect(hits.some(h => h.content.includes("delivery"))).toBe(true);
    for (const hit of hits) {
      expect(hit.content).toBe(text.slice(hit.start, hit.end));
      expect(hit.content).not.toMatch(/[\uD800-\uDFFF]/u);
    }
  });
});
