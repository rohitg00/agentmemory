import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpRequest } from "@iii-dev/helpers/http";

type Handler = (req: HttpRequest) => Promise<{ status_code: number; body: unknown }>;

let createEmbeddingProvider: typeof import("../src/providers/embedding/index.js").createEmbeddingProvider;
let setEmbeddingProvider: typeof import("../src/functions/search.js").setEmbeddingProvider;
let handlers: Map<string, Handler>;
const trigger = vi.fn(async () => null);

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("AGENTMEMORY_ENV_FILE", join(tmpdir(), `am-embedding-status-${randomUUID()}.env`));
  for (const key of [
    "EMBEDDING_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY",
    "OPENAI_EMBEDDING_API_KEY", "VOYAGE_API_KEY", "COHERE_API_KEY", "OPENROUTER_API_KEY",
  ]) vi.stubEnv(key, undefined);
  ({ createEmbeddingProvider } = await import("../src/providers/embedding/index.js"));
  ({ setEmbeddingProvider } = await import("../src/functions/search.js"));
  await registerHandlers();
});

async function registerHandlers(secret?: string) {
  const { registerApiTriggers } = await import("../src/triggers/api.js");
  handlers = new Map();
  trigger.mockClear();
  const sdk = {
    registerFunction: (id: string, handler: Handler) => handlers.set(id, handler),
    registerTrigger: () => {},
    trigger,
  };
  const kv = { backend: "file", get: async () => null, list: async () => [] };
  registerApiTriggers(sdk as never, kv as never, secret);
}

afterEach(() => {
  setEmbeddingProvider(null);
  vi.unstubAllEnvs();
});

async function expectEmbeddingStatus(expected: string) {
  const request = { method: "GET", headers: {}, query_params: {} } as HttpRequest;
  const flags = await handlers.get("api::config-flags")!(request);
  expect(flags.status_code).toBe(200);
  expect.soft(flags.body).toMatchObject({ embeddingProvider: expected });
  const status = await handlers.get("api::status")!(request);
  expect(status.status_code).toBe(200);
  expect.soft(status.body).toMatchObject({ provider: { embeddings: expected } });
}

describe("file import scope", () => {
  it("advertises only an isolated worker's required destination", async () => {
    const request = { method: "GET", headers: {}, query_params: {} } as HttpRequest;
    const flags = () => handlers.get("api::config-flags")!(request);
    vi.stubEnv("AGENT_ID", "  owner  ");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    expect((await flags()).body).toMatchObject({ isolatedImportAgentId: null });
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    expect((await flags()).body).toMatchObject({ isolatedImportAgentId: "owner" });
  });

  it("forwards only an explicit file import and rejects malformed flags", async () => {
    const send = (body: object) => handlers.get("api::import")!({
      method: "POST", headers: {}, query_params: {}, body: { exportData: {}, ...body },
    } as HttpRequest);
    expect((await send({ fileImport: "true" })).status_code).toBe(400);
    expect(trigger).not.toHaveBeenCalled();
    await send({ fileImport: true, agentId: "ignored" });
    expect(trigger).toHaveBeenCalledWith({ function_id: "mem::import", payload: { exportData: {}, fileImport: true } });
    await send({});
    expect(trigger).toHaveBeenLastCalledWith({ function_id: "mem::import", payload: { exportData: {} } });
  });
});

describe("embedding provider API status", () => {
  it("reports active scoring and completed CUDA work only on authenticated, opted-in status requests", async () => {
    const { setVectorIndex } = await import("../src/functions/search.js");
    const { VectorIndex } = await import("../src/state/vector-index.js");
    const secret = randomUUID();
    const read = (headers: Record<string, string> = {}) =>
      handlers.get("api::status")!({ method: "GET", headers, query_params: {} } as HttpRequest);
    const auth = { authorization: `Bearer ${secret}` };
    vi.stubEnv("AGENTMEMORY_VECTOR_BACKEND", "node");
    const index = new VectorIndex();
    setVectorIndex(index);
    try {
      vi.stubEnv("AGENTMEMORY_VECTOR_BACKEND", "cuda");
      expect((await read()).body).not.toHaveProperty("index.cudaScoredRows");
      await registerHandlers(secret);
      expect((await read()).status_code).toBe(401);
      expect((await read(auth)).body).toMatchObject({ index: { vectorBackend: "node", cudaScoredRows: 0 } });
      Object.defineProperties(index, { backend: { value: "cuda" }, cudaScoredRows: { value: 512 } });
      expect((await read(auth)).body).toMatchObject({ index: { vectorBackend: "cuda", cudaScoredRows: 512 } });
      setVectorIndex(null);
      expect((await read(auth)).body).toMatchObject({ index: { vectorBackend: null, cudaScoredRows: 0 } });
      vi.stubEnv("AGENTMEMORY_VECTOR_BACKEND", undefined);
      const usual = (await read(auth)).body;
      expect(usual).not.toHaveProperty("index.vectorBackend");
      expect(usual).not.toHaveProperty("index.cudaScoredRows");
    } finally {
      setVectorIndex(null);
    }
  });

  it("reports none when an unsupported setting creates no runtime provider", async () => {
    vi.stubEnv("EMBEDDING_PROVIDER", "unsupported");
    const provider = await createEmbeddingProvider();
    expect(provider).toBeNull();
    setEmbeddingProvider(provider);
    await expectEmbeddingStatus("none");
  });

  it("reports none when no embedding provider is configured", async () => {
    const provider = await createEmbeddingProvider();
    expect(provider).toBeNull();
    setEmbeddingProvider(provider);
    await expectEmbeddingStatus("none");
  });

  it("reports the active provider and dimensions even if configuration changes", async () => {
    vi.stubEnv("EMBEDDING_PROVIDER", "local");
    setEmbeddingProvider(await createEmbeddingProvider());
    await expectEmbeddingStatus("local (384 dims)");
    vi.stubEnv("EMBEDDING_PROVIDER", "unsupported");
    await expectEmbeddingStatus("local (384 dims)");
  });

  it("stops reporting a configured provider after it is cleared", async () => {
    vi.stubEnv("EMBEDDING_PROVIDER", "local");
    setEmbeddingProvider(await createEmbeddingProvider());
    setEmbeddingProvider(null);
    await expectEmbeddingStatus("none");
  });

  it("does not report a provider whose construction failed", async () => {
    vi.stubEnv("EMBEDDING_PROVIDER", "openai");
    await expect(createEmbeddingProvider()).rejects.toThrow("API key is required");
    await expectEmbeddingStatus("none");
  });
});
