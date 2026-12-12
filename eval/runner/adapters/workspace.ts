import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { registerWorker } from "iii-sdk";
import { composeNamespace } from "../../../src/cli/compose-project.js";
import { LocalEmbeddingProvider } from "../../../src/providers/embedding/local.js";
import { sessionText } from "../input.js";
import { startSandbox, type LocalSandbox } from "../sandbox.js";
import type { Adapter, RankedDoc, Session } from "../types.js";
import { identity, provision, workspace } from "../workspace-client.js";
import { localHybridModel } from "./local-hybrid.js";

export const workspaceModes = ["workspace", "workspace-session", "workspace-hybrid", "workspace-hybrid-session"] as const;
export type WorkspaceMode = typeof workspaceModes[number];

export function workspaceMode(value?: string, baseline = "agentmemory"): WorkspaceMode | undefined {
  if (value === undefined || value === baseline) return;
  const key = workspaceModes.find(mode => mode === value);
  if (!key) throw new Error("Expected " + baseline + " or " + workspaceModes.join(", "));
  return key;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function* chunks(text: string, size: number) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + size, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    const part = text.slice(start, end);
    if (part.trim()) yield part;
    start = end;
  }
}

async function attachEmbedding(server: LocalSandbox) {
  const model = new LocalEmbeddingProvider({ revision: localHybridModel.revision, local_files_only: true });
  await model.embed("warmup");
  const port = Number(new URL(server.baseUrl).port);
  const sdk = registerWorker("ws://127.0.0.1:" + (port + 46023), {
    workerName: "evaluation-embedding", namespace: composeNamespace(port),
    otel: { enabled: false }, enableMetricsReporting: false,
  });
  try {
    sdk.registerFunction("workspace::embed", async ({ texts }: { texts: string[] }) => {
      const vectors = await model.embedBatch(texts);
      return { model: localHybridModel.model + "@" + localHybridModel.revision, vectors: vectors.map(v => Array.from(v)) };
    });
    for (let attempt = 0; attempt < 50; attempt++) {
      const ready = await sdk.trigger({ function_id: "workspace::embed", payload: { texts: ["ready"] },
        timeoutMs: 1000 }).catch(() => null);
      if (ready) return sdk;
      await sleep(100);
    }
    throw new Error("Offline embedding worker did not register");
  } catch (error) {
    await sdk.shutdown();
    throw error;
  }
}

type Request = (body: object) => ReturnType<typeof workspace>;

export class WorkspaceCorpus {
  private readonly sources = new Map<string, string>();
  private readonly sessions = new Map<string, string[]>();

  constructor(private readonly mode: WorkspaceMode, private readonly request: Request) {}

  async add(sessions: Session[], replace = false) {
    for (const session of sessions) {
      const previous = this.sessions.get(session.id);
      const parts = [...chunks(sessionText(session), 128_000)];
      if (!session.id || !parts.length) throw new Error("Workspace source needs an ID and nonempty content");
      if (previous && (!replace || previous.length !== 1 || parts.length !== 1)) {
        throw new Error("Duplicate workspace source");
      }
      const key = digest(session.id);
      const ids: string[] = [];
      for (const [index, content] of parts.entries()) {
        const saved = await this.request({
          op: "save", session: key, eventId: [key, index, previous?.[0]].join("."),
          ...(previous && { supersedes: previous[0] }), messages: [{ role: "source", content }],
        });
        const id = saved.body?.id;
        if (saved.status !== 201 || typeof id !== "string" || !id || this.sources.has(id)) {
          throw new Error("Workspace ingestion failed, HTTP " + saved.status);
        }
        this.sources.set(id, session.id);
        ids.push(id);
      }
      if (previous) this.sources.delete(previous[0]);
      this.sessions.set(session.id, ids);
    }
  }

  private async search(query: string, limit: number, verifyOnly = false) {
    const grouped = this.mode.endsWith("-session");
    const response = await this.request({
      op: "search", query, limit,
      ranking: !verifyOnly && this.mode.includes("hybrid") ? "hybrid" : "lexical",
      ...(grouped && { groupBy: "session" }),
    });
    const { results, indexedSessions } = response.body ?? {};
    if (response.status !== 200 || !Array.isArray(results) || results.length > limit) {
      throw new Error("Workspace retrieval failed, HTTP " + response.status);
    }
    if (indexedSessions !== this.sessions.size) throw new Error("Incomplete workspace index");
    const distinct = new Map<string, RankedDoc>();
    for (const hit of results) {
      const sessionId = this.sources.get(hit?.sourceId);
      if (!sessionId || hit.session !== digest(sessionId) || !Number.isFinite(hit.score) || typeof hit.content !== "string") {
        throw new Error("Workspace returned an invalid or out-of-scope passage");
      }
      if (grouped && distinct.has(sessionId)) throw new Error("Duplicate grouped workspace result");
      if (!distinct.has(sessionId)) distinct.set(sessionId, { sessionId, score: hit.score, content: hit.content });
    }
    return [...distinct.values()];
  }

  async verify(expected: number) {
    if (expected !== this.sessions.size) throw new Error("Unexpected workspace import count");
    await this.search("index verification", 1, true);
    return expected;
  }

  async query(query: string, k: number) {
    if (!Number.isInteger(k) || k < 1 || k > 100) throw new Error("Workspace k must be between 1 and 100");
    const limit = this.mode.endsWith("-session") ? k : 100;
    const parts = [...chunks(query, 4096)];
    if (parts.length < 2) return parts.length ? (await this.search(parts[0], limit)).slice(0, k) : [];
    // Some tasks supply a conversation as the query. Keep all windows and
    // combine their source ranks without comparing raw scores across queries.
    const fused = new Map<string, RankedDoc>();
    for (const part of parts) {
      for (const [i, hit] of (await this.search(part, limit)).entries()) {
        const current = fused.get(hit.sessionId) ?? { ...hit, score: 0 };
        current.score += 1 / (61 + i);
        fused.set(hit.sessionId, current);
      }
    }
    return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, k);
  }
}

const MAX_HOST_CHARS = 8 * 1024 * 1024;

export class WorkspaceAdapter implements Adapter<WorkspaceCorpus> {
  readonly name: string;
  private server?: LocalSandbox;
  private worker?: Awaited<ReturnType<typeof attachEmbedding>>;
  private readonly actor = identity("evaluation");
  private sequence = 0;
  private retainedChars = 0;

  constructor(readonly mode: WorkspaceMode, private readonly start = () => startSandbox(), private readonly reuse = false) {
    this.name = "agentmemory-http-" + mode;
  }

  forRun() {
    return new WorkspaceAdapter(this.mode, this.start, true);
  }

  async init(sessions: Session[]) {
    try {
      if (!this.server) {
        this.server = await this.start();
        await provision(this.server, [this.actor]);
        if (this.mode.includes("hybrid")) this.worker = await attachEmbedding(this.server);
      }
      const server = this.server;
      const project = "corpus-" + ++this.sequence;
      const state = new WorkspaceCorpus(this.mode, body => workspace(server, this.actor, { ...body, project }));
      const chars = sessions.reduce((sum, session) => sum + session.content.length, 0);
      this.retainedChars += chars;
      // Check for an empty project and prime incremental indexing before a
      // large import. Never use a benchmark question or answer as a warmup.
      if (chars >= MAX_HOST_CHARS) await state.verify(0);
      await state.add(sessions);
      return state;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  query(query: string, state: WorkspaceCorpus, k: number) {
    return state.query(query, k);
  }

  async teardown() {
    if (!this.reuse || this.sequence >= 32 || this.retainedChars >= MAX_HOST_CHARS) await this.close();
  }

  async close() {
    const { worker, server } = this;
    this.worker = undefined;
    this.server = undefined;
    this.sequence = 0;
    this.retainedChars = 0;
    try { await worker?.shutdown(); } finally { await server?.close(); }
  }
}

export function workspaceReceipt(adapter: Adapter) {
  if (!(adapter instanceof WorkspaceAdapter)) return {};
  const hybrid = adapter.mode.includes("hybrid");
  return { workspace: {
    ranking: hybrid ? "hybrid" : "lexical", groupBy: adapter.mode.endsWith("-session") ? "session" : "passage",
    ...(hybrid && { embedding: localHybridModel }), queryWindowChars: 4096,
  } };
}

// Reuse only the disposable process, never a corpus or an index. Every group
// has an independent project and the host is recycled to bound retained state.
export async function withWorkspaceRun<T>(adapters: Adapter[], run: (active: Adapter[]) => Promise<T>) {
  const active = adapters.map(a => a instanceof WorkspaceAdapter ? a.forRun() : a);
  try {
    return await run(active);
  } finally {
    await Promise.all(active.map(a => a instanceof WorkspaceAdapter ? a.close() : undefined));
  }
}
