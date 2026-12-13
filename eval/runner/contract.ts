import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { registerWorker } from "iii-sdk";
import type { HttpRequest } from "@iii-dev/helpers/http";
import { z } from "zod";
import { readHeader, timingSafeCompare } from "../../src/auth.js";
import { composeNamespace } from "../../src/cli/compose-project.js";
import { getBindings } from "../../src/runtime/bindings.js";
import { identity, provision, workspace } from "./workspace-client.js";
import { startSandbox } from "./sandbox.js";

const identifier = z.string().min(1).max(2048).refine(s => s.trim() !== "");
const add = z.strictObject({
  user_id: identifier, request_id: identifier, session_id: identifier,
  messages: z.array(z.strictObject({
    role: z.string().trim().min(1).max(64),
    content: z.string().min(1).max(128_000),
    timestamp: z.number().int().optional(),
  })).min(1).max(512),
});
const search = z.strictObject({
  user_id: identifier, query: z.string().max(4096),
  top_k: z.number().int().min(1).max(100),
  options: z.array(z.string()).optional(),
});

function opaque(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function hasKey(req: HttpRequest, key: string) {
  const auth = readHeader(req.headers, "authorization");
  const header = readHeader(req.headers, "x-api-key");
  if (auth && header) return false;
  const supplied = auth ? /^(?:Bearer|Token) (\S+)$/.exec(auth)?.[1] : header;
  return !!supplied && timingSafeCompare(supplied, key);
}

function failure(status_code: number) {
  return { status_code, body: { error: "Evaluation request failed" } };
}

interface Passage {
  id: string;
  content: string;
  date?: string;
  role: string;
  score: number;
}

function render(row: Passage) {
  const time = row.date ? "[" + row.date.slice(0, 16).replace("T", " ") + "] " : "";
  return { id: row.id, content: time + row.role + ": " + row.content, score: row.score,
    ...(row.date && { created_at: row.date }) };
}

// This worker attaches only to its own disposable engine, never a configured
// personal daemon. It uses the same authenticated API as a remote agent.
export async function startEvaluation(key: string, expand = true, ownerSignal?: AbortSignal) {
  if (!/^\S{32,512}$/.test(key)) throw new Error("A separate evaluation key of at least 32 characters is required");
  const server = await startSandbox(ownerSignal);
  const actor = identity("evaluation");
  const url = server.baseUrl + "/eval";
  const engine = "ws://127.0.0.1:" + (Number(new URL(url).port) + 46023);

  async function handle(operation: "add" | "search", req: HttpRequest) {
    if (!hasKey(req, key)) return failure(401);
    try {
      if (operation === "add") {
        const parsed = add.safeParse(req.body);
        if (!parsed.success) return failure(400);
        const { user_id, request_id, session_id, messages } = parsed.data;
        const saved = await workspace(server, actor, {
          op: "save", project: opaque(user_id), eventId: opaque(request_id), session: opaque(session_id), messages,
        });
        if (saved.status !== 200 && saved.status !== 201) return failure(saved.status);
        return { status_code: 200, body: { success: true, request_id, user_id, session_id } };
      }
      const parsed = search.safeParse(req.body);
      if (!parsed.success) return failure(400);
      const { user_id, query, top_k } = parsed.data;
      if (!query.trim()) return { status_code: 200, body: { data: [] } };
      const found = await workspace(server, actor, {
        op: "search", project: opaque(user_id), query, limit: top_k, expand,
      });
      if (found.status !== 200) return failure(found.status);
      return { status_code: 200, body: { data: found.body.results.map(render) } };
    } catch {
      return failure(503);
    }
  }

  async function attach() {
    const sdk = registerWorker(engine, {
      workerName: "evaluation", namespace: composeNamespace(Number(new URL(url).port)),
      otel: { enabled: false }, enableMetricsReporting: false,
    });
    try {
      const bindings = getBindings(sdk);
      for (const operation of ["add", "search"] as const) {
        const id = "evaluation::" + operation;
        sdk.registerFunction(id, async (req: HttpRequest) => handle(operation, req));
        bindings.http({ function_id: id,
          config: { api_path: "/agentmemory/eval/" + operation, http_method: "POST" } });
      }
      sdk.registerFunction("evaluation::health", async () => ({ status_code: 200, body: { status: "ok" } }));
      bindings.http({ function_id: "evaluation::health",
        config: { api_path: "/agentmemory/eval/health", http_method: "GET" } });
      for (let i = 0; i < 100; i++) {
        ownerSignal?.throwIfAborted();
        const reply = await fetch(url + "/health", { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
        if (reply) {
          await reply.body?.cancel();
          if (reply.ok) return sdk;
        }
        await sleep(100);
      }
      throw new Error("Evaluation worker failed to register");
    } catch (error) {
      await sdk.shutdown();
      throw error;
    }
  }

  try {
    await provision(server, [actor]);
    let sdk = await attach();
    return {
      url,
      async restart() {
        await sdk.shutdown();
        await server.restart();
        sdk = await attach();
      },
      async close() {
        try { await sdk.shutdown(); } finally { await server.close(); }
      },
    };
  } catch (error) {
    await server.close();
    throw error;
  }
}
