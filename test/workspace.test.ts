import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceIndex } from "../src/functions/evidence.js";
import { registerWorkspaceFunction, workspaceRequest } from "../src/functions/workspace.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import type { WorkspaceRecord } from "../src/types.js";

vi.mock("../src/functions/audit.js", () => ({ recordAudit: vi.fn() }));

const tokens = [0, 1, 2].map(() => randomBytes(32).toString("hex"));
const permissions = ["read", "write", "forget", "export"];
const credentials = tokens.map((token, i) => ({
  tokenSha256: createHash("sha256").update(token).digest("hex"), id: "p" + i,
}));
let directory: string;
let invoke: (input: any) => Promise<any>;
let store: Map<string, Map<string, any>>;

async function configure(allowed = ["read"]) {
  const principals = credentials.map((p, i) => ({
    ...p, grants: [{ team: "atlas", permissions: [permissions, allowed, []][i] }],
  }));
  await writeFile(join(directory, "workspaces.json"), JSON.stringify({ principals }));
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
  const kv = {
    async get(scope: string, id: string) { return store.get(scope)?.get(id) ?? null; },
    async set(scope: string, id: string, record: unknown) {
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
