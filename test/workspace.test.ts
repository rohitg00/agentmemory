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
