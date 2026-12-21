import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compressWithRetry } from "../src/eval/self-correct.js";
import { CompressOutputSchema } from "../src/eval/schemas.js";
import { parseCompressionXml } from "../src/prompts/compression-output.js";
import { COMPRESSION_SYSTEM } from "../src/prompts/compression.js";
import { SUMMARY_SYSTEM, REDUCE_SYSTEM } from "../src/prompts/summary.js";
import { ResilientProvider } from "../src/providers/resilient.js";
import { llmCallerDeadline, llmTimeoutBudgetMs, withLlmDeadline } from "../src/providers/_fetch.js";
import { FallbackChainProvider } from "../src/providers/fallback-chain.js";
import {
  OpenRouterProvider,
  incompleteRetryBudget,
} from "../src/providers/openrouter.js";
import type { MemoryProvider } from "../src/types.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

const complete = {
  choices: [{ finish_reason: "stop", message: { content: "<facts>ok</facts>" } }],
};
const cutBeforeContent = {
  model: "vendor/reasoner",
  choices: [
    {
      finish_reason: "length",
      message: { content: null, reasoning: "PRIVATE REASONING" },
    },
  ],
  usage: { completion_tokens: 4096, completion_tokens_details: { reasoning_tokens: 4096 } },
};
const cutMidAnswer = {
  choices: [{ finish_reason: "length", message: { content: "<facts>partial" } }],
};

let warn: ReturnType<typeof vi.spyOn>;

function respond(...bodies: Array<unknown | Response>) {
  const fetch = vi.spyOn(globalThis, "fetch");
  for (const body of bodies) {
    fetch.mockResolvedValueOnce(
      body instanceof Response
        ? body
        : new Response(JSON.stringify(body), { status: 200 }),
    );
  }
  return fetch;
}

function sentBudgets(fetch: ReturnType<typeof respond>): number[] {
  return fetch.mock.calls.map(
    ([, init]) => JSON.parse((init as RequestInit).body as string).max_tokens,
  );
}

function sentBodies(fetch: ReturnType<typeof respond>): Array<Record<string, unknown>> {
  return fetch.mock.calls.map(([, init]) =>
    JSON.parse((init as RequestInit).body as string),
  );
}

const ISOLATED_ENV = [
  "OPENROUTER_RETRY_INCOMPLETE",
  "OPENROUTER_REASONING_EFFORT",
  "OPENROUTER_INCLUDE_REASONING",
  "AGENTMEMORY_LLM_TIMEOUT_MS",
  "MAX_TOKENS",
] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = Object.fromEntries(ISOLATED_ENV.map((key) => [key, process.env[key]]));
  for (const key of ISOLATED_ENV) process.env[key] = "";
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ISOLATED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("OpenRouter incomplete completion retry", () => {
  it.each(["compress", "summarize"] as const)(
    "%s retries once with a larger budget when reasoning ate the whole budget",
    async (method) => {
      const fetch = respond(cutBeforeContent, complete);
      const provider = new OpenRouterProvider("secret-key", "openrouter/free", 4096, OPENROUTER_URL);
      expect(await provider[method]("SYSTEM", "USER")).toBe("<facts>ok</facts>");
      expect(sentBudgets(fetch)).toEqual([4096, 8192]);
      expect(sentBodies(fetch).every((b) => b["model"] === "openrouter/free")).toBe(true);
      const logged = String(warn.mock.calls);
      expect(logged).toContain("vendor/reasoner");
      expect(logged).not.toMatch(/PRIVATE|secret-key|SYSTEM|USER/);
    },
  );

  it("retries a truncated answer and returns the complete one", async () => {
    const fetch = respond(cutMidAnswer, complete);
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>ok</facts>");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retries a blank answer that stopped normally", async () => {
    const fetch = respond(
      { choices: [{ finish_reason: "stop", message: { content: "  " } }] },
      complete,
    );
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>ok</facts>");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns the first partial answer when the retry comes back empty", async () => {
    const fetch = respond(cutMidAnswer, cutBeforeContent);
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>partial");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns the first partial answer when the retry request fails", async () => {
    // 500 is retried at the fetch layer (#2035), so queue all three attempts.
    respond(
      cutMidAnswer,
      new Response("upstream down", { status: 500 }),
      new Response("upstream down", { status: 500 }),
      new Response("upstream down", { status: 500 }),
    );
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>partial");
  });

  it("returns a still-truncated retry answer instead of throwing", async () => {
    const longer = {
      choices: [{ finish_reason: "length", message: { content: "<facts>longer partial" } }],
    };
    respond(cutMidAnswer, longer);
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>longer partial");
  });

  it("keeps the first partial answer when the retry is shorter and still cut off", async () => {
    const shorter = {
      choices: [{ finish_reason: "length", message: { content: "<f" } }],
    };
    respond(cutMidAnswer, shorter);
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>partial");
  });

  it.each(["content_filter", "tool_calls", "error"])(
    "keeps the first partial answer when the retry ends with %s",
    async (finish_reason) => {
      respond(cutMidAnswer, {
        choices: [{ finish_reason, message: { content: "<facts>other answer that is longer" } }],
      });
      const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
      expect(await provider.compress("s", "u")).toBe("<facts>partial");
    },
  );

  it("takes a complete retry answer even when it is shorter", async () => {
    respond(cutMidAnswer, { choices: [{ finish_reason: "stop", message: { content: "<f/>" } }] });
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<f/>");
  });

  it("stops after one retry and reports the retry budget", async () => {
    const fetch = respond(cutBeforeContent, cutBeforeContent);
    const provider = new OpenRouterProvider("k", "m", 12000, OPENROUTER_URL);
    await expect(provider.summarize("s", "u")).rejects.toThrow(/hit max_tokens \(16384\)/);
    expect(sentBudgets(fetch)).toEqual([12000, 16384]);
  });

  it("does not retry when the configured budget is already at the ceiling", async () => {
    const fetch = respond(cutBeforeContent);
    const provider = new OpenRouterProvider("k", "m", 16384, OPENROUTER_URL);
    await expect(provider.compress("s", "u")).rejects.toThrow(/hit max_tokens \(16384\)/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["content_filter", "tool_calls", undefined])(
    "does not retry finish_reason %s",
    async (finish_reason) => {
      const fetch = respond({ choices: [{ finish_reason, message: { content: null } }] });
      const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
      await expect(provider.compress("s", "u")).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("does not retry refusals", async () => {
    const fetch = respond({
      choices: [{ finish_reason: "stop", message: { content: null, refusal: "no" } }],
    });
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    await expect(provider.compress("s", "u")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([400, 401])("does not add a completion retry on HTTP %s", async (status) => {
    const fetch = respond(new Response("upstream failure", { status }));
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    await expect(provider.compress("s", "u")).rejects.toThrow(String(status));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not add a completion retry on HTTP 500 beyond the fetch-layer retries", async () => {
    // 500 is a transient status retried inside fetchWithTimeout (#2035):
    // initial attempt + two bounded retries, then the error surfaces with
    // no extra completion retry on top.
    const fetch = respond(
      new Response("upstream failure", { status: 500 }),
      new Response("upstream failure", { status: 500 }),
      new Response("upstream failure", { status: 500 }),
    );
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    await expect(provider.compress("s", "u")).rejects.toThrow("500");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(["false", "0"])(
    "OPENROUTER_RETRY_INCOMPLETE=%s turns the retry off and keeps base behaviour",
    async (value) => {
      process.env["OPENROUTER_RETRY_INCOMPLETE"] = value;
      const fetch = respond(cutMidAnswer);
      const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
      expect(await provider.compress("s", "u")).toBe("<facts>partial");
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
});

describe("OpenRouter retry budget bounds", () => {
  it.each([
    [256, 4096],
    [4096, 8192],
    [6000, 12000],
    [8192, 16384],
    [12000, 16384],
    [16383, 16384],
  ])("max_tokens %i retries with %i", (configured, retry) => {
    expect(incompleteRetryBudget(configured)).toBe(retry);
  });

  it.each([16384, 20000, Number.NaN])("max_tokens %s does not retry", (configured) => {
    expect(incompleteRetryBudget(configured)).toBeUndefined();
  });
});

describe("OpenRouter retry deadline", () => {
  it("caps the shared budget under the iii invocation timeout", () => {
    expect(llmTimeoutBudgetMs(300_000)).toBe(170_000);
    expect(llmTimeoutBudgetMs(5_000)).toBe(5_000);
  });

  it("skips the retry when the first attempt used up the shared deadline", async () => {
    process.env["AGENTMEMORY_LLM_TIMEOUT_MS"] = "300000";
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
      now += 169_500;
      return new Response(JSON.stringify(cutMidAnswer), { status: 200 });
    });
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>partial");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("gives the retry only the time left on the shared deadline", async () => {
    process.env["AGENTMEMORY_LLM_TIMEOUT_MS"] = "10000";
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms);
    });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        now += 7_000;
        return new Response(JSON.stringify(cutBeforeContent), { status: 200 });
      })
      .mockResolvedValueOnce(new Response(JSON.stringify(complete), { status: 200 }));
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>ok</facts>");
    expect(timeouts).toEqual([10_000, 3_000]);
  });
});

describe("OpenRouter retry and the caller's deadline", () => {
  it("nested caller deadlines keep the earliest one", async () => {
    expect(llmCallerDeadline()).toBeUndefined();
    await withLlmDeadline(5_000, () =>
      withLlmDeadline(9_000, async () => {
        expect(llmCallerDeadline()).toBe(5_000);
      }),
    );
  });

  it("skips the retry when the caller has too little time left", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetch = respond(cutMidAnswer);
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    const result = await withLlmDeadline(now + 2_500, () => provider.compress("s", "u"));
    expect(result).toBe("<facts>partial");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("limits the retry to the caller's remaining time minus a reserve", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms);
    });
    respond(cutBeforeContent, complete);
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    await withLlmDeadline(now + 10_000, () => provider.compress("s", "u"));
    expect(timeouts).toEqual([60_000, 8_000]);
  });

  it("returns the first partial answer before the caller's timer when the retry hangs", async () => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(cutMidAnswer), { status: 200 }))
      .mockImplementationOnce((_url, init) => new Promise<Response>((_, reject) => {
        const signal = (init as RequestInit).signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
    const provider = new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL);
    const callerMs = 3_500;
    const deadline = Date.now() + callerMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      withLlmDeadline(deadline, () => provider.compress("s", "u")),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("caller timed out"), callerMs);
      }),
    ]).finally(() => clearTimeout(timer));
    expect(result).toBe("<facts>partial");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("OpenRouter retry inside a fallback chain", () => {
  const backup = (): MemoryProvider & { calls: number } => {
    const stub = {
      name: "backup",
      calls: 0,
      compress: async () => {
        stub.calls++;
        return "<facts>backup</facts>";
      },
      summarize: async () => "<facts>backup</facts>",
    };
    return stub;
  };

  it("hands a blank answer to the next provider instead of retrying", async () => {
    const fetch = respond(cutBeforeContent);
    const next = backup();
    const chain = new FallbackChainProvider([
      new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL),
      next,
    ]);
    expect(await chain.compress("s", "u")).toBe("<facts>backup</facts>");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(next.calls).toBe(1);
  });

  it("still retries a cut-off answer, since the chain would not fall back on it", async () => {
    const fetch = respond(cutMidAnswer, complete);
    const next = backup();
    const chain = new FallbackChainProvider([
      new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL),
      next,
    ]);
    expect(await chain.compress("s", "u")).toBe("<facts>ok</facts>");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(next.calls).toBe(0);
  });

  it("retries a blank answer when OpenRouter is the last provider", async () => {
    const fetch = respond(cutBeforeContent, complete);
    const chain = new FallbackChainProvider([
      { name: "down", compress: async () => { throw new Error("down"); }, summarize: async () => "" },
      new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL),
    ]);
    expect(await chain.compress("s", "u")).toBe("<facts>ok</facts>");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("Gemini shares the class but keeps base behaviour", () => {
  it("returns partial content from a truncated answer without retrying", async () => {
    const fetch = respond(cutMidAnswer);
    const provider = new OpenRouterProvider("k", "gemini-flash", 4096, GEMINI_URL);
    expect(await provider.compress("s", "u")).toBe("<facts>partial");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry when the budget ran out before any content", async () => {
    const fetch = respond(cutBeforeContent);
    const provider = new OpenRouterProvider("k", "gemini-flash", 4096, GEMINI_URL);
    await expect(provider.compress("s", "u")).rejects.toThrow(/hit max_tokens \(4096\)/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never sends OpenRouter reasoning controls", async () => {
    process.env["OPENROUTER_REASONING_EFFORT"] = "low";
    process.env["OPENROUTER_INCLUDE_REASONING"] = "true";
    const fetch = respond(complete);
    await new OpenRouterProvider("k", "gemini-flash", 4096, GEMINI_URL).compress("s", "u");
    expect(sentBodies(fetch)[0]).not.toHaveProperty("reasoning");
  });
});

describe("OPENROUTER_INCLUDE_REASONING", () => {
  const summary = "<summary><title>Saved preferences</title><narrative>The editor now saves indentation settings.</narrative></summary>";
  const observation = "<observation><type>decision</type><title>Build</title><facts><fact>Tests passed.</fact></facts><narrative>Verified the build locally.</narrative><importance>5</importance></observation>";
  const provider = (url = OPENROUTER_URL) => new OpenRouterProvider("k", "m", 4096, url);
  const reply = (message: object, finish_reason = "stop") => ({ choices: [{ message, finish_reason }] });

  it.each([
    ["compress", "observation", "reasoning"],
    ["summarize", "summary", "reasoning_content"],
  ] as const)("recovers a complete requested %s document without another call", async (method, root, field) => {
    process.env.OPENROUTER_INCLUDE_REASONING = " TRUE ";
    process.env.OPENROUTER_REASONING_EFFORT = "low";
    const xml = root === "summary" ? summary : observation;
    const fetch = respond(reply({ content: " ", reasoning: " ", [field]: xml }));
    expect(await provider()[method](root === "summary" ? SUMMARY_SYSTEM : COMPRESSION_SYSTEM, "u")).toBe(xml);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sentBodies(fetch)[0].reasoning).toEqual({ effort: "low", exclude: false });
    expect(sentBodies(fetch)[0]).not.toHaveProperty("include_reasoning");
  });

  it.each([
    ["summarize", "summary", "<summary><title>Draft</title></summary>"],
    ["summarize", "summary", "<summary><title>Draft</title><narrative>Too short</narrative></summary>"],
    ["compress", "observation", "<observation><title>Draft</title></observation>"],
    ["summarize", "summary", summary.replace("</summary>", "<files><file>README.md</file></summary>")],
    ["summarize", "summary", summary.replace("<title>", "<title>Earlier</title><title>")],
    ["summarize", "summary", summary.replace("<narrative>", "<narrative >")],
    ["summarize", "summary", summary.replace("</title>", "</title >")],
    ["summarize", "summary", summary.replace("</summary>", "<files><file >main.ts</file></files></summary>")],
    ["summarize", "summary", summary.replace("The editor now saves indentation settings.", "```xml``````xml``````xml```")],
    ["summarize", "summary", summary.replace("The editor now saves indentation settings.", "<private>Hidden details</private>")],
    ["summarize", "summary", summary.replace("The editor now saves indentation settings.", "token=" + "x".repeat(24))],
  ] as const)("lets the backup provider handle incomplete %s XML in reasoning", async (method, root, draft) => {
    process.env.OPENROUTER_INCLUDE_REASONING = "true";
    const fetch = respond(reply({ content: null, reasoning: draft }));
    const next = vi.fn(async () => root === "summary" ? summary : observation);
    const chain = new FallbackChainProvider([provider(), { name: "backup", compress: next, summarize: next }]);
    expect(await chain[method](root === "summary" ? SUMMARY_SYSTEM : COMPRESSION_SYSTEM, "u")).toBe(root === "summary" ? summary : observation);
    expect(next).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("lets the last provider correct incomplete XML without returning the rejected reasoning", async () => {
    process.env.OPENROUTER_INCLUDE_REASONING = "true";
    const draft = "<observation><title>Private draft</title></observation>";
    const fetch = respond(reply({ reasoning: draft }), reply({ reasoning_content: observation }));
    const resilient = new ResilientProvider(provider());
    const validate = vi.fn((xml: string) => {
      const parsed = CompressOutputSchema.safeParse(parseCompressionXml(xml));
      return parsed.success ? { valid: true as const, data: parsed.data } : { valid: false as const };
    });
    const result = await compressWithRetry(resilient, COMPRESSION_SYSTEM, "input", validate);
    expect(result).toMatchObject({ valid: true, retried: true, data: { title: "Build" } });
    expect(validate.mock.calls).toEqual([[""], [observation]]);
    expect(sentBudgets(fetch)).toEqual([4096, 4096]);
    expect(JSON.stringify(sentBodies(fetch)[1])).toContain("previous response was invalid");
    expect(JSON.stringify(sentBodies(fetch))).not.toContain("Private draft");
    expect(resilient.circuitState).toMatchObject({ state: "closed", failures: 0 });
  });

  it("keeps the circuit closed after repeated malformed structured output", async () => {
    process.env.OPENROUTER_INCLUDE_REASONING = "true";
    const draft = reply({ reasoning: "<summary><title>Incomplete</title></summary>" });
    const fetch = respond(draft, draft, draft, reply({ content: summary }));
    const resilient = new ResilientProvider(provider());
    for (let i = 0; i < 3; i++) {
      expect(await resilient.summarize(SUMMARY_SYSTEM, "u")).toBe("");
    }
    expect(resilient.circuitState).toMatchObject({ state: "closed", failures: 0 });
    expect(await resilient.summarize(SUMMARY_SYSTEM, "u")).toBe(summary);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("retains the first partial answer when the larger retry returns an invalid draft", async () => {
    process.env.OPENROUTER_INCLUDE_REASONING = "true";
    const fetch = respond(cutMidAnswer, reply({ reasoning: "<summary><title>Draft</title></summary>" }));
    expect(await provider().summarize(SUMMARY_SYSTEM, "u")).toBe("<facts>partial");
    expect(sentBudgets(fetch)).toEqual([4096, 8192]);
  });

  it("recovers a structured merge summary with all three lists", async () => {
    process.env.OPENROUTER_INCLUDE_REASONING = "true";
    const xml = summary.replace("</summary>",
      "<decisions><decision>Use tabs</decision></decisions><files><file>README.md</file></files><concepts><concept>Tabs</concept></concepts></summary>");
    respond(reply({ reasoning: xml }));
    expect(await provider().summarize(REDUCE_SYSTEM, "u")).toBe(xml);
  });

  it("prefers the final answer and keeps the same controls on the bounded retry", async () => {
    process.env.OPENROUTER_INCLUDE_REASONING = "1";
    const fetch = respond(
      reply({ content: null, reasoning: summary }, "length"),
      reply({ content: "final", reasoning: summary }),
    );
    expect(await provider().summarize(SUMMARY_SYSTEM, "u")).toBe("final");
    expect(sentBudgets(fetch)).toEqual([4096, 8192]);
    expect(sentBodies(fetch).map((body) => body.reasoning)).toEqual([{ exclude: false }, { exclude: false }]);
  });

  it.each(["", "false", "0", "invalid"])("does not recover XML when set to %j", async (value) => {
    process.env.OPENROUTER_INCLUDE_REASONING = value;
    process.env.OPENROUTER_RETRY_INCOMPLETE = "false";
    const fetch = respond(reply({ content: null, reasoning: summary }));
    await expect(provider().summarize(SUMMARY_SYSTEM, "u")).rejects.toThrow(/reasoning but no answer/);
    expect(sentBodies(fetch)[0].reasoning).toEqual(value === "false" || value === "0" ? { exclude: true } : undefined);
  });

  it("rejects prose, drafts, wrong formats, refusals, filtered and Gemini replies without logging them", async () => {
    process.env.OPENROUTER_INCLUDE_REASONING = "true";
    process.env.OPENROUTER_RETRY_INCOMPLETE = "false";
    const cases = [
      reply({ reasoning: "private" }),
      reply({ reasoning: "private " + summary }),
      reply({ reasoning: summary + summary }),
      reply({ reasoning_content: "<summary><title>private</title>" }),
      reply({ reasoning: "<observation><title>private</title></observation>" }),
      reply({ refusal: "denied", reasoning: summary }),
      reply({ reasoning: summary }, "content_filter"),
      reply({ reasoning_details: [{ text: "private" }] }),
    ];
    const fetch = respond(...cases, reply({ reasoning: summary }));
    for (const _ of cases) {
      await expect(provider().summarize(SUMMARY_SYSTEM, "u")).rejects.toThrow(/reasoning but no answer/);
    }
    await expect(provider(GEMINI_URL).summarize(SUMMARY_SYSTEM, "u")).rejects.toThrow(/reasoning but no answer/);
    expect(sentBodies(fetch).at(-1)).not.toHaveProperty("reasoning");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  });
});

describe("OPENROUTER_REASONING_EFFORT", () => {
  it("sends nothing extra when unset", async () => {
    const fetch = respond(complete);
    await new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL).compress("s", "u");
    expect(Object.keys(sentBodies(fetch)[0]!).sort()).toEqual(["max_tokens", "messages", "model"]);
  });

  it("sends reasoning.effort on both attempts when set", async () => {
    process.env["OPENROUTER_REASONING_EFFORT"] = " Low ";
    const fetch = respond(cutBeforeContent, complete);
    await new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL).compress("s", "u");
    for (const body of sentBodies(fetch)) {
      expect(body["reasoning"]).toEqual({ effort: "low" });
    }
  });

  it("ignores an unknown value with a warning", async () => {
    process.env["OPENROUTER_REASONING_EFFORT"] = "extreme";
    const fetch = respond(complete);
    await new OpenRouterProvider("k", "m", 4096, OPENROUTER_URL).compress("s", "u");
    expect(sentBodies(fetch)[0]).not.toHaveProperty("reasoning");
    expect(String(warn.mock.calls)).toContain("OPENROUTER_REASONING_EFFORT");
  });
});
