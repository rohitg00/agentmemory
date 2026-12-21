import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("node:dns/promises", () => ({
  lookup: async (host: string, options?: { all?: boolean }) => {
    const addresses = [{ address: "203.0.113.10", family: 4 }];
    if (host === "mixed.example.com") addresses.push({ address: "10.0.0.1", family: 4 });
    return options?.all ? addresses : addresses[0];
  },
}));

import { detachForgottenSources, pendingGraphCleanup } from "../src/functions/graph.js";
import { registerMeshFunction } from "../src/functions/mesh.js";
import { KV } from "../src/state/schema.js";
import type {
  MeshPeer,
  Memory,
  Action,
  SemanticMemory,
  ProceduralMemory,
  MemoryRelation,
  GraphNode,
  GraphEdge,
} from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

describe("Mesh Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    sdk = mockSdk();
    kv = mockKV();
    vi.clearAllMocks();
    registerMeshFunction(sdk as never, kv as never);
  });

  describe("mesh-register", () => {
    it("registers a valid peer", async () => {
      const result = (await sdk.trigger("mem::mesh-register", {
        url: "https://peer1.example.com",
        name: "peer-1",
        sharedScopes: ["memories"],
      })) as { success: boolean; peer: MeshPeer };

      expect(result.success).toBe(true);
      expect(result.peer.url).toBe("https://peer1.example.com");
      expect(result.peer.name).toBe("peer-1");
      expect(result.peer.status).toBe("disconnected");
      expect(result.peer.sharedScopes).toEqual(["memories"]);
      expect(result.peer.id).toMatch(/^peer_/);

      const peers = await kv.list<MeshPeer>("mem:mesh");
      expect(peers.length).toBe(1);
    });

    it("rejects a peer when any resolved address is private", async () => {
      const result = await sdk.trigger("mem::mesh-register", {
        url: "https://mixed.example.com",
        name: "mixed-peer",
      });

      expect(result).toMatchObject({ success: false, error: expect.stringContaining("private/local address") });
      expect(await kv.list(KV.mesh)).toEqual([]);
    });

    it("uses expanded default sharedScopes when not provided", async () => {
      const result = (await sdk.trigger("mem::mesh-register", {
        url: "https://peer2.example.com",
        name: "peer-2",
      })) as { success: boolean; peer: MeshPeer };

      expect(result.success).toBe(true);
      expect(result.peer.sharedScopes).toEqual([
        "memories",
        "actions",
        "semantic",
        "procedural",
        "relations",
        "graph:nodes",
        "graph:edges",
      ]);
    });

    it("stores syncFilter when provided", async () => {
      const result = (await sdk.trigger("mem::mesh-register", {
        url: "https://peer3.example.com",
        name: "peer-3",
        syncFilter: { project: "/my/project" },
      })) as { success: boolean; peer: MeshPeer };

      expect(result.success).toBe(true);
      expect(result.peer.syncFilter).toEqual({ project: "/my/project" });
    });

    it("returns error when url is missing", async () => {
      const result = (await sdk.trigger("mem::mesh-register", {
        name: "peer-1",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("url and name are required");
    });

    it("returns error when name is missing", async () => {
      const result = (await sdk.trigger("mem::mesh-register", {
        url: "https://peer1.example.com",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("url and name are required");
    });

    it("returns error for duplicate url", async () => {
      await sdk.trigger("mem::mesh-register", {
        url: "https://peer1.example.com",
        name: "peer-1",
      });

      const result = (await sdk.trigger("mem::mesh-register", {
        url: "https://peer1.example.com",
        name: "peer-1-duplicate",
      })) as { success: boolean; error: string; peerId: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("peer already registered");
      expect(result.peerId).toBeDefined();
    });
  });

  describe("mesh-list", () => {
    it("returns empty list when no peers registered", async () => {
      const result = (await sdk.trigger("mem::mesh-list", {})) as {
        success: boolean;
        peers: MeshPeer[];
      };

      expect(result.success).toBe(true);
      expect(result.peers).toEqual([]);
    });

    it("returns all registered peers", async () => {
      await sdk.trigger("mem::mesh-register", {
        url: "https://peer1.example.com",
        name: "peer-1",
      });
      await sdk.trigger("mem::mesh-register", {
        url: "https://peer2.example.com",
        name: "peer-2",
      });

      const result = (await sdk.trigger("mem::mesh-list", {})) as {
        success: boolean;
        peers: MeshPeer[];
      };

      expect(result.success).toBe(true);
      expect(result.peers.length).toBe(2);
      expect(result.peers.map((p) => p.name).sort()).toEqual(["peer-1", "peer-2"]);
    });
  });

  describe("mesh-sync", () => {
    it("reports deferred work only for affected peers and preserves the aggregate retry flag", async () => {
      const client = mockSdk();
      const state = mockKV();
      registerMeshFunction(client as never, state as never, "mesh-secret");
      for (const name of ["waiting", "done"]) {
        await client.trigger("mem::mesh-register", { name, url: "https://" + name + ".example.com" });
      }
      vi.stubGlobal("fetch", vi.fn(async (url: string) =>
        Response.json({ accepted: 1, retry: url.startsWith("https://waiting.") })));
      try {
        const result = await client.trigger("mem::mesh-sync", { direction: "push" }) as {
          retry?: boolean; results: Array<{ peerName: string; retry?: boolean }>;
        };
        expect(result.retry).toBe(true);
        expect(result.results.map(row => [row.peerName, row.retry])).toEqual([["waiting", true], ["done", undefined]]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each(["pending", "mixed", "forgotten", "trimmed", "edited"])(
      "rechecks a predecessor whose source becomes %s between pull pages", async kind => {
        const client = mockSdk(), state = mockKV();
        registerMeshFunction(client as never, state as never, "mesh-secret");
        const checkpoint = "2026-01-01T00:00:00.000Z";
        const peer = { id: "peer", name: "peer", url: "https://peer.example.com", status: "connected",
          sharedScopes: ["graph:edges"], lastSyncAt: checkpoint };
        await state.set(KV.mesh, peer.id, peer);
        await state.set(KV.forgottenObservations, "gone", { sessionId: "s" });
        const prior = { id: "v1", sourceNodeId: "a", targetNodeId: "b", type: "related_to", weight: 1,
          createdAt: "2026-01-02T00:00:00Z", isLatest: false, supersededBy: "v2",
          sourceObservationIds: ["mixed", "trimmed", "edited"].includes(kind) ? ["held", "other"] : ["held"] };
        const lost = { ...prior, id: "v2", isLatest: true, supersededBy: undefined,
          createdAt: "2026-01-03T00:00:00Z", sourceObservationIds: ["gone"] };
        let first = true;
        vi.stubGlobal("fetch", vi.fn(async (url: string) => {
          if (!new URL(url).searchParams.has("cursor")) return Response.json({ graphEdges: [prior], nextCursor: "1" });
          if (first) {
            first = false;
            if (kind === "forgotten") await state.set(KV.forgottenObservations, "held", { sessionId: "busy" });
            else if (kind === "trimmed" || kind === "edited") {
              await detachForgottenSources(state as never, new Set(["held"]), "busy");
              if (kind === "edited") {
                const row = await state.get<GraphEdge>(KV.graphEdges, prior.id);
                await state.set(KV.graphEdges, prior.id, { ...row, weight: 2 });
              }
            } else {
              await state.set(KV.observations("busy"), "held", { id: "held", sessionId: "busy" });
              await state.set(KV.pendingForget, "busy", { sessionId: "busy", ids: ["held"] });
              pendingGraphCleanup.add("busy");
            }
          }
          return Response.json({ graphEdges: [lost] });
        }));
        const pull = () => client.trigger("mem::mesh-sync", { peerId: peer.id, direction: "pull" });
        try {
          expect((await pull()).results[0].errors).toEqual([]);
          if (kind === "trimmed" || kind === "edited") {
            const row = await state.get<GraphEdge>(KV.graphEdges, prior.id);
            expect(row?.sourceObservationIds).toEqual(["other"]);
            expect(row?.weight).toBe(kind === "edited" ? 2 : 1);
            expect(row?.isLatest).toBe(kind === "trimmed");
            expect(row?.supersededBy).toBe(kind === "trimmed" ? undefined : "v2");
            expect(await state.get(KV.graphEdgeKey, "a|b|related_to")).toBe(kind === "trimmed" ? prior.id : null);
            expect((await state.get<MeshPeer>(KV.mesh, peer.id))!.syncCheckpoints!.pull).not.toBe(checkpoint);
            return;
          }
          expect(await state.get(KV.graphEdges, prior.id)).toEqual(prior);
          expect(await state.get(KV.graphEdgeKey, "a|b|related_to")).toBeNull();
          if (kind !== "forgotten") {
            expect(peer.lastSyncAt).toBe(checkpoint);
            await state.delete(KV.pendingForget, "busy");
            pendingGraphCleanup.delete("busy");
            expect((await pull()).results[0].errors).toEqual([]);
            expect(await state.get(KV.graphEdgeKey, "a|b|related_to")).toBe(prior.id);
          }
          expect((await state.get<MeshPeer>(KV.mesh, peer.id))!.syncCheckpoints!.pull).not.toBe(checkpoint);
        } finally {
          vi.unstubAllGlobals();
          pendingGraphCleanup.delete("busy");
        }
      },
    );

    it("requires a configured shared secret", async () => {
      const regResult = (await sdk.trigger("mem::mesh-register", {
        url: "https://peer1.example.com",
        name: "peer-1",
      })) as { success: boolean; peer: MeshPeer };

      const result = (await sdk.trigger("mem::mesh-sync", {
        peerId: regResult.peer.id,
        direction: "push",
      })) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("AGENTMEMORY_SECRET");
    });

    it("sends authorization headers to peers when syncing", async () => {
      const authedSdk = mockSdk();
      const authedKv = mockKV();
      registerMeshFunction(authedSdk as never, authedKv as never, "mesh-secret");

      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ accepted: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const regResult = (await authedSdk.trigger("mem::mesh-register", {
        url: "https://peer2.example.com",
        name: "peer-2",
      })) as { success: boolean; peer: MeshPeer };

      const result = (await authedSdk.trigger("mem::mesh-sync", {
        peerId: regResult.peer.id,
        direction: "push",
      })) as { success: boolean; results: Array<{ errors: string[] }> };

      expect(result.success).toBe(true);
      expect(result.results[0].errors).toEqual([]);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://peer2.example.com/agentmemory/mesh/receive",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer mesh-secret",
            "x-agentmemory-mesh-retry": "1",
          }),
        }),
      );

      vi.unstubAllGlobals();
    });

    it("aborts when the peer repeats the same cursor and leaves lastSyncAt untouched", async () => {
      const authedSdk = mockSdk();
      const authedKv = mockKV();
      registerMeshFunction(authedSdk as never, authedKv as never, "mesh-secret");

      vi.stubGlobal("fetch", vi.fn(async () =>
        new Response(JSON.stringify({ memories: [], nextCursor: "cA" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ));

      const regResult = (await authedSdk.trigger("mem::mesh-register", {
        url: "https://peer-loop.example.com",
        name: "peer-loop",
      })) as { success: boolean; peer: MeshPeer };
      await authedKv.set(KV.mesh, regResult.peer.id, { ...regResult.peer, lastSyncAt: "2026-01-01T00:00:00.000Z" });

      const result = (await authedSdk.trigger("mem::mesh-sync", {
        peerId: regResult.peer.id,
        direction: "pull",
      })) as { success: boolean; results: Array<{ errors: string[] }> };

      expect(result.results[0].errors.some((e) => e.includes("cursor did not advance"))).toBe(true);
      const peer = await authedKv.get<MeshPeer>(KV.mesh, regResult.peer.id);
      expect(peer!.lastSyncAt).toBe("2026-01-01T00:00:00.000Z");

      vi.unstubAllGlobals();
    });

    it("does not advance lastSyncAt when the push fails but the pull succeeds", async () => {
      const authedSdk = mockSdk();
      const authedKv = mockKV();
      registerMeshFunction(authedSdk as never, authedKv as never, "mesh-secret");

      vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/mesh/receive")) {
          return new Response("boom", { status: 500 });
        }
        return new Response(JSON.stringify({ memories: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }));

      const regResult = (await authedSdk.trigger("mem::mesh-register", {
        url: "https://peer-pushfail.example.com",
        name: "peer-pushfail",
      })) as { success: boolean; peer: MeshPeer };
      await authedKv.set(KV.mesh, regResult.peer.id, { ...regResult.peer, lastSyncAt: "2026-01-01T00:00:00.000Z" });

      const result = (await authedSdk.trigger("mem::mesh-sync", {
        peerId: regResult.peer.id,
        direction: "both",
      })) as { success: boolean; results: Array<{ errors: string[]; pulled?: number }> };

      expect(result.results[0].errors.some((e) => e.includes("push failed"))).toBe(true);
      const peer = await authedKv.get<MeshPeer>(KV.mesh, regResult.peer.id);
      expect(peer!.lastSyncAt).toBe("2026-01-01T00:00:00.000Z");

      vi.unstubAllGlobals();
    });

    it("scopes the push and every pull page to the peer project filter", async () => {
      const authedSdk = mockSdk();
      const authedKv = mockKV();
      registerMeshFunction(authedSdk as never, authedKv as never, "mesh-secret");
      const base = { type: "pattern", title: "t", content: "c", createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z", concepts: [], files: [], sessionIds: [], strength: 5, version: 1, isLatest: true };
      await authedKv.set(KV.memories, "m-alpha", { ...base, id: "m-alpha", project: "alpha" });
      await authedKv.set(KV.memories, "m-beta", { ...base, id: "m-beta", project: "beta" });

      const pushed: Array<{ id: string }> = [];
      const pullUrls: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: { body?: string }) => {
        const url = String(input);
        if (url.endsWith("/mesh/receive")) {
          pushed.push(...((JSON.parse(init!.body!) as { memories?: Array<{ id: string }> }).memories ?? []));
          return new Response(JSON.stringify({ accepted: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        pullUrls.push(url);
        const body = pullUrls.length === 1 ? { memories: [], nextCursor: "c1" } : { memories: [] };
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }));

      const regResult = (await authedSdk.trigger("mem::mesh-register", {
        url: "https://peer-scoped.example.com",
        name: "peer-scoped",
        syncFilter: { project: "alpha" },
      })) as { success: boolean; peer: MeshPeer };

      const result = (await authedSdk.trigger("mem::mesh-sync", {
        peerId: regResult.peer.id,
        direction: "both",
      })) as { success: boolean; results: Array<{ errors: string[] }> };

      expect(result.results[0].errors).toEqual([]);
      expect(pushed.map((m) => m.id)).toEqual(["m-alpha"]);
      expect(pullUrls).toHaveLength(2);
      for (const url of pullUrls) {
        expect(new URL(url).searchParams.get("project")).toBe("alpha");
        expect(new URL(url).searchParams.get("limit")).toBe("500");
      }

      vi.unstubAllGlobals();
    });

    it.each(["push", "pull"])("does not resurrect a forgotten memory after a narrow %s or skip an omitted scope", async direction => {
      const client = mockSdk(), state = mockKV();
      registerMeshFunction(client as never, state as never, "mesh-secret");
      const checkpoint = "2026-01-01T00:00:00.000Z";
      const peer = { id: "narrow", name: "narrow", url: "https://peer.example.com", status: "connected",
        sharedScopes: ["memories", "actions"], lastSyncAt: checkpoint };
      await state.set(KV.mesh, peer.id, peer);
      const memory = { id: "m", updatedAt: "2026-01-02T00:00:00.000Z" };
      const action = { ...memory, id: "a" };
      if (direction === "push") {
        await state.set(KV.memories, memory.id, memory);
        await state.set(KV.actions, action.id, action);
      }
      let remote: typeof memory | undefined;
      let gotAction = false;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
        if (direction === "pull") return Response.json(new URL(url).searchParams.get("since")! < memory.updatedAt
          ? { memories: [memory], actions: [action] } : {});
        const payload = JSON.parse(String(init.body));
        if (payload.memories?.length) remote = payload.memories[0];
        if (payload.actions?.length) gotAction = true;
        return Response.json({ accepted: 1 });
      }));
      const sync = async (scopes?: string[]) => {
        const result = await client.trigger("mem::mesh-sync", { peerId: peer.id, direction, scopes });
        expect(result.results[0].errors).toEqual([]);
      };
      const read = () => direction === "pull" ? state.get(KV.memories, memory.id) : remote ?? null;
      try {
        await sync(["memories"]);
        expect(await read()).toMatchObject(memory);
        remote = undefined;
        if (direction === "pull") await state.delete(KV.memories, memory.id);
        await sync(["memories"]);
        expect.soft(await read()).toBeNull();
        await sync();
        expect.soft(await read()).toBeNull();
        expect(direction === "pull" ? !!await state.get(KV.actions, action.id) : gotAction).toBe(true);
        // Older workers use lastSyncAt for the opposite direction too.
        expect((await state.get<MeshPeer>(KV.mesh, peer.id))?.lastSyncAt).toBe(checkpoint);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("stamps push-only success with the sync start time", async () => {
      const authedSdk = mockSdk();
      const authedKv = mockKV();
      registerMeshFunction(authedSdk as never, authedKv as never, "mesh-secret");

      const start = new Date("2026-03-02T12:00:00.000Z");
      vi.useFakeTimers({ now: start });
      vi.stubGlobal("fetch", vi.fn(async () => {
        vi.setSystemTime(new Date("2026-03-02T12:04:00.000Z"));
        return new Response(JSON.stringify({ accepted: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }));

      const regResult = (await authedSdk.trigger("mem::mesh-register", {
        url: "https://peer-push.example.com",
        name: "peer-push",
      })) as { success: boolean; peer: MeshPeer };

      const result = (await authedSdk.trigger("mem::mesh-sync", {
        peerId: regResult.peer.id,
        direction: "push",
      })) as { success: boolean; results: Array<{ errors: string[] }> };

      expect(result.results[0].errors).toEqual([]);
      const peer = await authedKv.get<MeshPeer>(KV.mesh, regResult.peer.id);
      expect(peer!.lastSyncAt).toBeUndefined();
      expect(peer!.syncCheckpoints).toEqual({ push: "2026-03-02T12:00:00.000Z" });

      const since: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        since.push(new URL(url).searchParams.get("since")!);
        return Response.json({});
      }));
      const pull = { peerId: regResult.peer.id, direction: "pull" };
      await authedSdk.trigger("mem::mesh-sync", { ...pull, scopes: ["memories"] });
      await authedSdk.trigger("mem::mesh-sync", pull);
      await authedSdk.trigger("mem::mesh-sync", pull);
      expect(since).toEqual(["", "", "2026-03-02T12:04:00.000Z"]);
      expect((await authedKv.get<MeshPeer>(KV.mesh, peer!.id))!.lastSyncAt).toBe(start.toISOString());

      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it("stamps the pull checkpoint with the sync start time after a successful pull", async () => {
      const authedSdk = mockSdk();
      const authedKv = mockKV();
      registerMeshFunction(authedSdk as never, authedKv as never, "mesh-secret");

      const start = new Date("2026-03-01T12:00:00.000Z");
      vi.useFakeTimers({ now: start });
      vi.stubGlobal("fetch", vi.fn(async () => {
        vi.setSystemTime(new Date("2026-03-01T12:05:00.000Z"));
        return new Response(JSON.stringify({ memories: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }));

      const regResult = (await authedSdk.trigger("mem::mesh-register", {
        url: "https://peer-time.example.com",
        name: "peer-time",
      })) as { success: boolean; peer: MeshPeer };

      const result = (await authedSdk.trigger("mem::mesh-sync", {
        peerId: regResult.peer.id,
        direction: "pull",
      })) as { success: boolean; results: Array<{ errors: string[] }> };

      expect(result.results[0].errors).toEqual([]);
      const peer = await authedKv.get<MeshPeer>(KV.mesh, regResult.peer.id);
      expect(peer!.lastSyncAt).toBeUndefined();
      expect(peer!.syncCheckpoints?.pull).toBe("2026-03-01T12:00:00.000Z");

      vi.unstubAllGlobals();
      vi.useRealTimers();
    });
  });

  describe("mesh-receive", () => {
    it.each(["older", "equal", "wrong successor time", "wrong native version", "wrong endpoint"])(
      "does not reopen a temporal edge from rejected or mismatched peer history (%s)", async scenario => {
        const prior = { id: "v1", type: "related_to", sourceNodeId: "a", targetNodeId: "b", weight: 1,
          version: 1, createdAt: "2026-10-12T12:00:00.000Z", isLatest: false, supersededBy: "v2",
          supersessionClosed: true, tvalidEnd: "2026-10-13T12:00:00.000Z", sourceObservationIds: ["live"] };
        const mismatch = scenario.startsWith("wrong");
        const lost = { ...prior, id: "v2", version: 2, isLatest: true, supersededBy: undefined,
          createdAt: mismatch ? "2026-10-12T13:00:00.000Z" : prior.tvalidEnd, sourceObservationIds: ["gone"] };
        if (scenario === "wrong native version") Object.assign(lost, { tcommit: lost.createdAt, version: 5 });
        if (scenario === "wrong endpoint") Object.assign(lost, { tcommit: lost.createdAt, targetNodeId: "c" });
        await kv.set(KV.forgottenObservations, "gone", { sessionId: "s" });
        if (!mismatch) await kv.set(KV.graphEdges, prior.id, prior);
        const peer = mismatch ? prior : { ...prior, weight: 2,
          createdAt: scenario === "older" ? "2026-10-11T12:00:00.000Z" : prior.createdAt };
        expect(await sdk.trigger("mem::mesh-receive", { graphEdges: [peer, lost] }))
          .toMatchObject({ accepted: mismatch ? 1 : 0 });
        expect(await kv.get(KV.graphEdges, prior.id)).toEqual(prior);
        expect(await kv.get(KV.graphEdgeKey, "a|b|related_to")).toBeNull();
      },
    );

    it.each(["exact", "enriched", "edited", "proven"])(
      "replays a predecessor after cleanup trimmed an interrupted transfer (%s)", async kind => {
        const prior = { id: "v1", type: "related_to", sourceNodeId: "a", targetNodeId: "b", weight: 1,
          createdAt: "2026-10-12T12:00:00.000Z", isLatest: false, supersededBy: "v2",
          sourceObservationIds: ["held", "live"] };
        const lost = { ...prior, id: "v2", isLatest: true, supersededBy: undefined,
          createdAt: "2026-10-13T12:00:00.000Z", sourceObservationIds: ["gone"] };
        const receive = (graphEdges: (typeof prior | typeof lost)[]) =>
          sdk.trigger("mem::mesh-receive", { graphEdges });
        expect(await receive([prior])).toMatchObject({ accepted: 1 });
        await detachForgottenSources(kv as never, new Set(["held", "gone"]), "s");
        const trimmed = await kv.get<GraphEdge>(KV.graphEdges, prior.id);
        expect(trimmed).toMatchObject({ sourceIdsComplete: false, sourceObservationIds: ["live"] });
        if (kind === "proven") {
          await kv.set(KV.graphEdges, prior.id, { ...trimmed, sourceIdsComplete: true, sourceIdsWitness: '["live"]' });
        }
        const enriched = kind === "enriched" || kind === "proven";
        await receive([{ ...prior, weight: kind === "edited" ? 2 : 1,
          sourceObservationIds: enriched ? ["held", "live", "added"] : prior.sourceObservationIds }, lost]);
        expect(await kv.get(KV.graphEdges, prior.id)).toMatchObject({
          weight: 1, isLatest: kind === "exact" || kind === "enriched",
          sourceObservationIds: kind === "enriched" ? ["live", "added"] : ["live"],
          ...(kind === "proven" ? { sourceIdsComplete: true, sourceIdsWitness: '["live"]' } : {}),
        });
      },
    );

    it("accepts only source additions when replaying a repaired temporal predecessor", async () => {
      const next = "2026-10-13T12:00:00.000Z";
      const prior = { id: "v1", type: "related_to", sourceNodeId: "a", targetNodeId: "b", weight: 1,
        version: 1, createdAt: "2026-10-12T12:00:00.000Z", isLatest: false, supersededBy: "v2",
        supersessionClosed: true, tvalidEnd: next, sourceObservationIds: ["live", "pending"] };
      const lost = { id: "v2", type: "related_to", sourceNodeId: "a", targetNodeId: "b", weight: 1,
        version: 2, createdAt: next, isLatest: true, sourceObservationIds: ["gone"] };
      await kv.set(KV.forgottenObservations, "gone", { sessionId: "s" });
      await kv.set(KV.pendingForget, "busy", { sessionId: "busy", ids: ["pending"] });
      await kv.set(KV.observations("busy"), "pending", { id: "pending", sessionId: "busy" });
      pendingGraphCleanup.add("busy");
      const receive = (edge = prior) => sdk.trigger("mem::mesh-receive", { graphEdges: [edge, lost] });
      try {
        expect(await receive()).toMatchObject({ accepted: 1, retry: true });
        expect(await kv.get(KV.graphEdges, "v1")).toMatchObject({ isLatest: true, sourceObservationIds: ["live"] });
      } finally {
        await kv.delete(KV.pendingForget, "busy");
        pendingGraphCleanup.delete("busy");
      }
      expect(await receive({ ...prior, weight: 2 })).toMatchObject({ accepted: 0 });
      expect(await receive()).toMatchObject({ accepted: 1 });
      const stored = await kv.get<GraphEdge>(KV.graphEdges, "v1");
      expect(stored).toMatchObject({ weight: 1, isLatest: true, sourceObservationIds: ["live", "pending"] });
      expect(stored?.supersededBy).toBeUndefined();
      expect(stored?.tvalidEnd).toBeUndefined();
      expect(await kv.get(KV.graphEdgeKey, "a|b|related_to")).toBe("v1");
      expect(await receive()).toMatchObject({ accepted: 0 });
    });

    it("accepts new memories", async () => {
      const mem: Memory = {
        id: "mem_1",
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
        type: "pattern",
        title: "Test memory",
        content: "Test content",
        concepts: ["test"],
        files: [],
        sessionIds: ["ses_1"],
        strength: 5,
        version: 1,
        isLatest: true,
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        memories: [mem],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);

      const stored = await kv.get<Memory>("mem:memories", "mem_1");
      expect(stored).toBeDefined();
      expect(stored!.title).toBe("Test memory");
    });

    it("accepts newer memory over existing (last-write-wins)", async () => {
      const older: Memory = {
        id: "mem_1",
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
        type: "pattern",
        title: "Old title",
        content: "Old content",
        concepts: [],
        files: [],
        sessionIds: [],
        strength: 5,
        version: 1,
        isLatest: true,
      };
      await kv.set("mem:memories", "mem_1", older);

      const newer: Memory = {
        ...older,
        updatedAt: "2026-03-02T00:00:00Z",
        title: "New title",
        content: "New content",
        version: 2,
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        memories: [newer],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);

      const stored = await kv.get<Memory>("mem:memories", "mem_1");
      expect(stored!.title).toBe("New title");
    });

    it("rejects older memory than existing", async () => {
      const existing: Memory = {
        id: "mem_1",
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-02T00:00:00Z",
        type: "pattern",
        title: "Existing title",
        content: "Existing content",
        concepts: [],
        files: [],
        sessionIds: [],
        strength: 5,
        version: 2,
        isLatest: true,
      };
      await kv.set("mem:memories", "mem_1", existing);

      const older: Memory = {
        ...existing,
        updatedAt: "2026-03-01T00:00:00Z",
        title: "Old title",
        version: 1,
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        memories: [older],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(0);

      const stored = await kv.get<Memory>("mem:memories", "mem_1");
      expect(stored!.title).toBe("Existing title");
    });

    it("skips memory entries with missing id", async () => {
      const result = (await sdk.trigger("mem::mesh-receive", {
        memories: [
          { updatedAt: "2026-03-01T00:00:00Z", title: "No ID" } as unknown as Memory,
        ],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(0);
    });

    it("skips memory entries with invalid date", async () => {
      const result = (await sdk.trigger("mem::mesh-receive", {
        memories: [
          {
            id: "mem_bad_date",
            updatedAt: "not-a-date",
            title: "Bad date",
          } as unknown as Memory,
        ],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(0);
    });

    it("accepts new actions", async () => {
      const action: Action = {
        id: "act_1",
        title: "Fix bug",
        description: "Fix the login bug",
        status: "pending",
        priority: 1,
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
        createdBy: "agent-1",
        tags: ["bug"],
        sourceObservationIds: [],
        sourceMemoryIds: [],
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        actions: [action],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);

      const stored = await kv.get<Action>("mem:actions", "act_1");
      expect(stored).toBeDefined();
      expect(stored!.title).toBe("Fix bug");
    });

    it("accepts newer action over existing (last-write-wins)", async () => {
      const older: Action = {
        id: "act_1",
        title: "Old action",
        description: "Old desc",
        status: "pending",
        priority: 1,
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
        createdBy: "agent-1",
        tags: [],
        sourceObservationIds: [],
        sourceMemoryIds: [],
      };
      await kv.set("mem:actions", "act_1", older);

      const newer: Action = {
        ...older,
        updatedAt: "2026-03-02T00:00:00Z",
        title: "Updated action",
        status: "done",
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        actions: [newer],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);

      const stored = await kv.get<Action>("mem:actions", "act_1");
      expect(stored!.title).toBe("Updated action");
      expect(stored!.status).toBe("done");
    });

    it("rejects older action than existing", async () => {
      const existing: Action = {
        id: "act_1",
        title: "Current action",
        description: "Current desc",
        status: "active",
        priority: 1,
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-02T00:00:00Z",
        createdBy: "agent-1",
        tags: [],
        sourceObservationIds: [],
        sourceMemoryIds: [],
      };
      await kv.set("mem:actions", "act_1", existing);

      const older: Action = {
        ...existing,
        updatedAt: "2026-03-01T00:00:00Z",
        title: "Stale action",
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        actions: [older],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(0);

      const stored = await kv.get<Action>("mem:actions", "act_1");
      expect(stored!.title).toBe("Current action");
    });

    it("skips action entries with missing id", async () => {
      const result = (await sdk.trigger("mem::mesh-receive", {
        actions: [
          { updatedAt: "2026-03-01T00:00:00Z", title: "No ID" } as unknown as Action,
        ],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(0);
    });

    it("skips action entries with invalid date", async () => {
      const result = (await sdk.trigger("mem::mesh-receive", {
        actions: [
          {
            id: "act_bad_date",
            updatedAt: "invalid-date-string",
            title: "Bad date",
          } as unknown as Action,
        ],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(0);
    });

    it("accepts both memories and actions in one call", async () => {
      const mem: Memory = {
        id: "mem_combo",
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
        type: "fact",
        title: "Combo memory",
        content: "Content",
        concepts: [],
        files: [],
        sessionIds: [],
        strength: 3,
        version: 1,
        isLatest: true,
      };
      const action: Action = {
        id: "act_combo",
        title: "Combo action",
        description: "Desc",
        status: "pending",
        priority: 2,
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
        createdBy: "agent-1",
        tags: [],
        sourceObservationIds: [],
        sourceMemoryIds: [],
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        memories: [mem],
        actions: [action],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(2);
    });

    it("returns zero accepted for empty arrays", async () => {
      const result = (await sdk.trigger("mem::mesh-receive", {
        memories: [],
        actions: [],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(0);
    });
  });

  describe("mesh-remove", () => {
    it("removes a registered peer", async () => {
      const regResult = (await sdk.trigger("mem::mesh-register", {
        url: "https://peer1.example.com",
        name: "peer-1",
      })) as { success: boolean; peer: MeshPeer };

      const result = (await sdk.trigger("mem::mesh-remove", {
        peerId: regResult.peer.id,
      })) as { success: boolean };

      expect(result.success).toBe(true);

      const peers = await kv.list<MeshPeer>("mem:mesh");
      expect(peers.length).toBe(0);
    });

    it("returns error when peerId is missing", async () => {
      const result = (await sdk.trigger("mem::mesh-remove", {})) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("peerId is required");
    });

    it("succeeds silently for non-existent peerId", async () => {
      const result = (await sdk.trigger("mem::mesh-remove", {
        peerId: "peer_nonexistent",
      })) as { success: boolean };

      expect(result.success).toBe(true);
    });
  });

  describe("mesh-receive expanded scopes", () => {
    it("accepts semantic memories", async () => {
      const sem: SemanticMemory = {
        id: "sem_1",
        fact: "React uses JSX",
        confidence: 0.9,
        sourceSessionIds: ["ses_1"],
        sourceMemoryIds: ["mem_1"],
        accessCount: 1,
        lastAccessedAt: "2026-03-01T00:00:00Z",
        strength: 7,
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        semantic: [sem],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);
      const stored = await kv.get<SemanticMemory>("mem:semantic", "sem_1");
      expect(stored).toBeDefined();
      expect(stored!.fact).toBe("React uses JSX");
    });

    it("accepts procedural memories", async () => {
      const proc: ProceduralMemory = {
        id: "proc_1",
        name: "Deploy to prod",
        steps: ["build", "test", "deploy"],
        triggerCondition: "on merge to main",
        frequency: 5,
        sourceSessionIds: ["ses_1"],
        strength: 8,
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        procedural: [proc],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);
      const stored = await kv.get<ProceduralMemory>("mem:procedural", "proc_1");
      expect(stored!.name).toBe("Deploy to prod");
    });

    it("accepts graph nodes", async () => {
      const node: GraphNode = {
        id: "gn_1",
        type: "concept",
        name: "typescript",
        properties: {},
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-03-01T00:00:00Z",
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        graphNodes: [node],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);
      const stored = await kv.get<GraphNode>("mem:graph:nodes", "gn_1");
      expect(stored!.name).toBe("typescript");
    });

    it("accepts graph edges", async () => {
      const edge: GraphEdge = {
        id: "ge_1",
        type: "uses",
        sourceNodeId: "gn_1",
        targetNodeId: "gn_2",
        weight: 1,
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-03-01T00:00:00Z",
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        graphEdges: [edge],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);
      const stored = await kv.get<GraphEdge>("mem:graph:edges", "ge_1");
      expect(stored!.type).toBe("uses");
    });

    it("accepts relations", async () => {
      const rel: MemoryRelation = {
        type: "supersedes",
        sourceId: "mem_2",
        targetId: "mem_1",
        createdAt: "2026-03-01T00:00:00Z",
        confidence: 0.95,
      };
      const relWithId = { ...rel, id: "rel_1" } as MemoryRelation & { id: string };

      const result = (await sdk.trigger("mem::mesh-receive", {
        relations: [relWithId],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);
    });

    it("accepts all scope types in one call", async () => {
      const mem: Memory = {
        id: "mem_all",
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
        type: "fact",
        title: "All scopes test",
        content: "Content",
        concepts: [],
        files: [],
        sessionIds: [],
        strength: 5,
        version: 1,
        isLatest: true,
      };
      const sem: SemanticMemory = {
        id: "sem_all",
        fact: "Test",
        confidence: 0.5,
        sourceSessionIds: [],
        sourceMemoryIds: [],
        accessCount: 0,
        lastAccessedAt: "2026-03-01T00:00:00Z",
        strength: 5,
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
      };
      const node: GraphNode = {
        id: "gn_all",
        type: "file",
        name: "test.ts",
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-03-01T00:00:00Z",
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        memories: [mem],
        semantic: [sem],
        graphNodes: [node],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(3);
    });

    it("applies LWW for semantic memories", async () => {
      const older: SemanticMemory = {
        id: "sem_lww",
        fact: "Old fact",
        confidence: 0.5,
        sourceSessionIds: [],
        sourceMemoryIds: [],
        accessCount: 1,
        lastAccessedAt: "2026-03-01T00:00:00Z",
        strength: 5,
        createdAt: "2026-03-01T00:00:00Z",
        updatedAt: "2026-03-01T00:00:00Z",
      };
      await kv.set("mem:semantic", "sem_lww", older);

      const newer: SemanticMemory = {
        ...older,
        fact: "New fact",
        updatedAt: "2026-03-02T00:00:00Z",
      };

      const result = (await sdk.trigger("mem::mesh-receive", {
        semantic: [newer],
      })) as { success: boolean; accepted: number };

      expect(result.success).toBe(true);
      expect(result.accepted).toBe(1);
      const stored = await kv.get<SemanticMemory>("mem:semantic", "sem_lww");
      expect(stored!.fact).toBe("New fact");
    });
  });
});

const bloatedIds = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}_${String(i).padStart(3, "0")}`);

describe("mesh-receive bounds graph provenance", () => {
  it("caps sourceObservationIds on received nodes and edges", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerMeshFunction(sdk as never, kv as never);
    const node: GraphNode = {
      id: "gn_peer",
      type: "file",
      name: "src/hot.ts",
      properties: {},
      sourceObservationIds: bloatedIds("obs", 500),
      createdAt: "2026-03-01T00:00:00Z",
    };
    const small: GraphNode = { ...node, id: "gn_small", sourceObservationIds: ["obs_a", "obs_b"] };
    const edge: GraphEdge = {
      id: "ge_peer",
      type: "related_to",
      sourceNodeId: "gn_peer",
      targetNodeId: "gn_small",
      weight: 0.5,
      sourceObservationIds: bloatedIds("eobs", 300),
      createdAt: "2026-03-01T00:00:00Z",
    };
    const result = (await sdk.trigger("mem::mesh-receive", {
      graphNodes: [node, small],
      graphEdges: [edge],
    })) as { success: boolean; accepted: number };
    expect(result.success).toBe(true);
    expect(result.accepted).toBe(3);
    const storedNode = await kv.get<GraphNode>("mem:graph:nodes", "gn_peer");
    const storedSmall = await kv.get<GraphNode>("mem:graph:nodes", "gn_small");
    const storedEdge = await kv.get<GraphEdge>("mem:graph:edges", "ge_peer");
    expect(storedNode!.sourceObservationIds).toEqual(bloatedIds("obs", 500).slice(-32));
    expect(storedNode!.name).toBe("src/hot.ts");
    expect(storedSmall!.sourceObservationIds).toEqual(["obs_a", "obs_b"]);
    expect(storedEdge!.sourceObservationIds).toEqual(bloatedIds("eobs", 300).slice(-32));
  });
});
