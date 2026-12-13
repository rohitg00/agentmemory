import { describe, expect, it } from "vitest";
import { createAnthropicBatchClient, messageParams, parseMessage } from "../eval/runner/qa/anthropic-batch.js";
import { runQaCommand } from "../eval/runner/qa/command.js";

const message = (id: string, text: string, stop = "end_turn") => ({ id: "msg_" + id, model: "claude-opus-5-5", stop_reason: stop,
  content: [{ type: "thinking", thinking: "..." }, { type: "text", text }], usage: { input_tokens: 10, output_tokens: 3 } });

function fakeApi(resultsFor: (ids: string[], round: number) => (object | string)[]) {
  const calls: Array<{ method: string; url: string; body?: { requests: Array<{ custom_id: string; params: Record<string, unknown> }> } }> = [];
  const submitted: string[][] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", url, body });
    expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("sk-ant-test-key");
    if (init?.method === "POST") {
      submitted.push(body.requests.map((r: { custom_id: string }) => r.custom_id));
      return Response.json({ id: "batch_" + submitted.length, processing_status: "in_progress", results_url: null });
    }
    const round = Number(url.match(/batch_(\d+)/)![1]);
    if (url.endsWith("/results")) {
      return new Response(resultsFor(submitted[round - 1], round).map((r) => typeof r === "string" ? r : JSON.stringify(r)).join("\n") + "\n");
    }
    return Response.json({ id: "batch_" + round, processing_status: "ended",
      results_url: "https://api.anthropic.com/v1/messages/batches/batch_" + round + "/results" });
  }) as typeof fetch;
  return { calls, submitted, fetchImpl };
}

function stalledBody(signal: AbortSignal | null | undefined) {
  if (!signal) throw new Error("Missing request deadline");
  return new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  }));
}

describe("Anthropic batch client", () => {
  it("sends queued requests as one batch and matches results by id", async () => {
    const api = fakeApi((ids) => [...ids].reverse().map((id) => ({ custom_id: id, result: { type: "succeeded", message: message(id, "answer " + id) } })));
    const client = createAnthropicBatchClient({ apiKey: "sk-ant-test-key", fetchImpl: api.fetchImpl, flushMs: 1, sleep: async () => {} });
    const [a, b] = await Promise.all([
      client.complete({ model: "claude-haiku-5-5", prompt: "note", temperature: 0, maxTokens: 500 }),
      client.complete({ model: "claude-opus-5-5", prompt: "answer", temperature: 0, maxTokens: 800 }),
    ]);
    expect(a).toMatchObject({ text: "answer r1", requestId: "msg_r1", responseModel: "claude-opus-5-5", usage: { promptTokens: 10, completionTokens: 3 } });
    expect(b.text).toBe("answer r2");
    expect(api.submitted).toEqual([["r1", "r2"]]);
    expect(api.calls[0].body!.requests[0].params).toEqual({ model: "claude-haiku-5-5", max_tokens: 500 + 4096,
      messages: [{ role: "user", content: "note" }] });
    expect(client).toMatchObject({ endpoint: "https://api.anthropic.com/v1", batchMode: "anthropic-message-batches", batchIds: ["batch_1"] });
  });

  it("marks a thinking model's cut-off reply, retries overloaded requests and fails the rest", async () => {
    const api = fakeApi((ids, round) => ids.map((id) => id === "r1" ? { custom_id: id, result: { type: "succeeded", message: message(id, "part", "max_tokens") } }
      : id === "r2" && round === 1 ? { custom_id: id, result: { type: "errored", error: { type: "error", error: { type: "overloaded_error" } } } }
      : id === "r2" ? { custom_id: id, result: { type: "succeeded", message: message(id, "retried") } }
      : { custom_id: id, result: { type: "errored", error: { type: "error", error: { type: "invalid_request_error" } } } }));
    const client = createAnthropicBatchClient({ apiKey: "sk-ant-test-key", fetchImpl: api.fetchImpl, flushMs: 1, sleep: async () => {} });
    const request = { model: "claude-opus-5-5", prompt: "q", temperature: 0, maxTokens: 10 };
    const [cut, retried, failed] = await Promise.allSettled([client.complete(request), client.complete(request), client.complete(request)]);
    expect(cut).toMatchObject({ status: "fulfilled", value: { text: "part", truncated: true } });
    expect(retried).toMatchObject({ status: "fulfilled", value: { text: "retried", attempts: 2 } });
    expect(failed).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("invalid_request_error") } });
    expect(api.submitted).toEqual([["r1", "r2", "r3"], ["r2"]]);
  });

  it("keeps the receipt when reasoning consumes the entire budget before any text", () => {
    const reply = { ...message("r1", "", "max_tokens"), content: [{ type: "thinking", thinking: "..." }] };
    expect(parseMessage(reply, true)).toEqual({ text: "", truncated: true, requestId: "msg_r1",
      responseModel: reply.model, usage: { promptTokens: 10, completionTokens: 3 } });
    expect(() => parseMessage(reply, false)).toThrow(/no text/);
    expect(() => parseMessage({ ...reply, stop_reason: "end_turn" }, true)).toThrow(/no text/);
  });

  it("preserves successful and requeued requests when a later result line is malformed", async () => {
    const success = (id: string) => ({ custom_id: id, result: { type: "succeeded", message: message(id, "ok") } });
    const api = fakeApi((ids, round) => round === 1
      ? [success(ids[0]), { custom_id: ids[1], result: { type: "expired" } }, "{broken"]
      : ids.map(success));
    const client = createAnthropicBatchClient({ apiKey: "sk-ant-test-key", fetchImpl: api.fetchImpl, flushMs: 1, sleep: async () => {} });
    const request = { model: "claude-opus-5-5", prompt: "q", temperature: 0, maxTokens: 10 };
    const [ok, retried, failed] = await Promise.allSettled([client.complete(request), client.complete(request), client.complete(request)]);
    expect(ok).toMatchObject({ status: "fulfilled", value: { attempts: 1 } });
    expect(retried).toMatchObject({ status: "fulfilled", value: { text: "ok", attempts: 2 } });
    expect(failed.status).toBe("rejected");
    expect(api.submitted).toEqual([["r1", "r2", "r3"], ["r2"]]);
  });

  it("stops after three submissions of an expired request", async () => {
    const api = fakeApi((ids) => ids.map((id) => ({ custom_id: id, result: { type: "expired" } })));
    const client = createAnthropicBatchClient({ apiKey: "sk-ant-test-key", fetchImpl: api.fetchImpl, maxBatch: 1, sleep: async () => {} });
    await expect(client.complete({ model: "claude-opus-5-5", prompt: "q", temperature: 0, maxTokens: 10 }))
      .rejects.toThrow(/expired after 3 attempts/);
    expect(api.submitted).toEqual([["r1"], ["r1"], ["r1"]]);
  });

  it("does not resubmit a creation POST when its response body times out", async () => {
    const attempts: AbortSignal[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      if (init?.signal) attempts.push(init.signal);
      return stalledBody(init?.signal);
    };
    const client = createAnthropicBatchClient({ apiKey: "sk-ant-test-key", fetchImpl, maxBatch: 1, timeoutMs: 20 });
    await expect(client.complete({ model: "claude-opus-5-5", prompt: "q", temperature: 0, maxTokens: 10 }))
      .rejects.toThrow(/not resubmitted/);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].aborted).toBe(true);
  });

  it("retries a stalled result download with a fresh deadline and no new batch", async () => {
    const api = fakeApi(([id]) => [{ custom_id: id, result: { type: "succeeded", message: message(id, "ok") } }]);
    const signals = new Set<AbortSignal>();
    let downloads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (!init?.signal) throw new Error("Missing request deadline");
      signals.add(init.signal);
      if (String(input).endsWith("/results") && ++downloads === 1) return stalledBody(init.signal);
      return api.fetchImpl(input, init);
    };
    const client = createAnthropicBatchClient({ apiKey: "sk-ant-test-key", fetchImpl, maxBatch: 1, timeoutMs: 20, sleep: async () => {} });
    await expect(client.complete({ model: "claude-opus-5-5", prompt: "q", temperature: 0, maxTokens: 10 }))
      .resolves.toMatchObject({ text: "ok", attempts: 1 });
    expect(api.submitted).toEqual([["r1"]]);
    expect(downloads).toBe(2);
    expect(signals.size).toBe(4);
  });

  it("rejects requests the batch path cannot reproduce", () => {
    expect(() => messageParams({ model: "gpt-4o-2024-08-06", prompt: "q", temperature: 0, maxTokens: 10 })).toThrow(/Claude/);
    expect(() => messageParams({ model: "claude-opus-5-5", prompt: "q", temperature: 0, maxTokens: 10, json: true })).toThrow(/plain text/);
    expect(messageParams({ model: "claude-sonnet-4-6", prompt: "q", temperature: 0, maxTokens: 10 }))
      .toEqual({ model: "claude-sonnet-4-6", temperature: 0, max_tokens: 10, messages: [{ role: "user", content: "q" }] });
  });

  it("needs the Anthropic API as the reader endpoint", async () => {
    await expect(runQaCommand("longmemeval-s", ["--batch", "--mock"])).rejects.toThrow(/--batch needs READER_BASE_URL/);
    const saved = process.env.READER_BASE_URL;
    process.env.READER_BASE_URL = "https://gateway.example.com/v1";
    try {
      await expect(runQaCommand("longmemeval-s", ["--batch"])).rejects.toThrow(/--batch needs READER_BASE_URL/);
      process.env.READER_BASE_URL = "https://api.anthropic.com/v1";
      await expect(runQaCommand("longmemeval-s", ["--batch"])).rejects.toThrow(/Claude models only.*gpt-4o/);
      await expect(runQaCommand("longmemeval-s", ["--batch", "--reader-model", "claude-opus-5-5", "--con", "--history-format", "json", "--note-model", "gpt-4o-mini"]))
        .rejects.toThrow(/Claude models only.*gpt-4o-mini/);
      await expect(runQaCommand("beam", ["--batch", "--reader-model", "claude-opus-5-5"])).rejects.toThrow(/LongMemEval and LoCoMo only/);
    } finally {
      if (saved === undefined) delete process.env.READER_BASE_URL; else process.env.READER_BASE_URL = saved;
    }
  });

  it("does not resubmit a batch whose creation lost its connection", async () => {
    let posts = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") posts++;
      throw new TypeError("socket hang up");
    }) as typeof fetch;
    const client = createAnthropicBatchClient({ apiKey: "sk-ant-test-key", fetchImpl, flushMs: 1, sleep: async () => {} });
    await expect(client.complete({ model: "claude-opus-5-5", prompt: "q", temperature: 0, maxTokens: 10 }))
      .rejects.toThrow(/not resubmitted/);
    expect(posts).toBe(1);
  });

  it("does not resubmit a batch whose creation got a server error", async () => {
    let posts = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") posts++;
      return new Response("gateway timeout", { status: 504 });
    }) as typeof fetch;
    const client = createAnthropicBatchClient({ apiKey: "sk-ant-test-key", fetchImpl, flushMs: 1, sleep: async () => {} });
    await expect(client.complete({ model: "claude-opus-5-5", prompt: "q", temperature: 0, maxTokens: 10 }))
      .rejects.toThrow(/HTTP 504.*not resubmitted/);
    expect(posts).toBe(1);
  });
});
