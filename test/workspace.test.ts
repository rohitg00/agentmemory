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
  registerWorkspaceFunction({ registerFunction: (_: string, fn: typeof invoke) => { invoke = fn; } } as never, kv as never);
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
  ])("keeps corroborated references from %s to %s", (source, supporting) => {
    const index = new EvidenceIndex([record("a", source), record("b", supporting)]);
    expect(index.search("billing", 3)[1]).toMatchObject({ sourceId: "b", relation: "reference" });
  });

  it.each([
    ["CAN handles billing telemetry.", "You can wait.", "CAN runs at 500 kbit/s."],
    ["`use` handles billing.", "We use the shared office.", "`use` documentation."],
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
