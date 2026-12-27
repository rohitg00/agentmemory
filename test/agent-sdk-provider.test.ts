import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// vi.mock is hoisted above module-scope `const`/`let`, so the factory's
// closure can't safely reference non-hoisted bindings. Use vi.hoisted to
// declare the mock's mutable state alongside the mock itself.
const state = vi.hoisted(() => ({
  queryCalls: [] as Array<{
    systemPrompt: string;
    userPrompt: string;
    options: Record<string, unknown>;
    childMarker?: string;
    connectors?: string;
    inheritsPath: boolean;
  }>,
  mockResult: "<result>ok</result>" as
    | string
    | null
    | Record<string, string>
    | ((systemPrompt: string, userPrompt: string) => string | Promise<string>),
  isError: false,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({
    prompt,
    options,
  }: {
    prompt: string;
    options: { systemPrompt: string } & Record<string, unknown>;
  }) => {
    const { env, ...safeOptions } = options;
    const child = env as NodeJS.ProcessEnv | undefined;
    state.queryCalls.push({
      systemPrompt: options.systemPrompt, userPrompt: prompt, options: safeOptions,
      connectors: child?.ENABLE_CLAUDEAI_MCP_SERVERS,
      childMarker: child?.AGENTMEMORY_SDK_CHILD, inheritsPath: child?.PATH === process.env.PATH,
    });
    async function* gen() {
      const value =
        typeof state.mockResult === "function"
          ? await state.mockResult(options.systemPrompt, prompt)
          : state.mockResult;
      yield { type: "result", subtype: "success", is_error: state.isError, result: value };
    }
    return gen();
  },
}));

import { AgentSDKProvider } from "../src/providers/agent-sdk.js";
import { createProvider } from "../src/providers/index.js";

beforeEach(() => {
  state.queryCalls.length = 0;
  state.mockResult = "<result>ok</result>";
  state.isError = false;
  vi.stubEnv("AGENTMEMORY_SDK_CHILD", undefined);
});

afterEach(() => vi.unstubAllEnvs());

describe("AgentSDKProvider child session isolation", () => {
  it("disables cloud connectors only for the isolated child", async () => {
    vi.stubEnv("ENABLE_CLAUDEAI_MCP_SERVERS", "true");
    await new AgentSDKProvider().summarize("sys", "user");
    expect(state.queryCalls[0].connectors).toBe("false");
    expect(process.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("true");
  });

  it("honors the deployment model when the SDK provider is selected", async () => {
    vi.stubEnv("AGENTMEMORY_ALLOW_AGENT_SDK", "true");
    vi.stubEnv("AGENTMEMORY_LLM_PROVIDER", undefined);
    vi.stubEnv("ANTHROPIC_MODEL", "deployment-model");
    for (const key of ["OPENAI", "ANTHROPIC", "GOOGLE", "GEMINI", "MINIMAX", "OPENROUTER"]) {
      vi.stubEnv(`${key}_API_KEY`, undefined);
    }
    const { loadConfig } = await import("../src/config.js");
    const config = loadConfig();
    expect(config.provider.provider).toBe("agent-sdk");
    await createProvider(config.provider).summarize("sys", "user");
    expect(state.queryCalls[0].options.model).toBe("deployment-model");
    expect(config.compressionModel).toBe("deployment-model");
  });

  it("runs the child without the host's settings, plugins, MCP servers, skills, tools or transcript", async () => {
    await new AgentSDKProvider().summarize("sys", "user");

    expect(state.queryCalls).toHaveLength(1);
    expect(state.queryCalls[0].options).toMatchObject({
      systemPrompt: "sys",
      maxTurns: 1,
      settingSources: [],
      tools: [],
      skills: [],
      persistSession: false,
    });
  });

  it("does not request strict MCP mode, which the CLI refuses when an enterprise managed-mcp.json exists", async () => {
    await new AgentSDKProvider().summarize("sys", "user");

    expect(state.queryCalls[0].options).not.toHaveProperty("strictMcpConfig");
  });

  it("isolates compress calls the same way as summarize calls", async () => {
    await new AgentSDKProvider().compress("sys", "user");

    expect(state.queryCalls[0].options).toMatchObject({
      settingSources: [],
      tools: [],
      skills: [],
      persistSession: false,
    });
  });

  it("sends the configured model, since isolation drops the host's model setting", async () => {
    await new AgentSDKProvider("claude-sonnet-5").summarize("sys", "user");

    expect(state.queryCalls[0].options.model).toBe("claude-sonnet-5");
  });

  it("leaves the model to the SDK when none is configured", async () => {
    await new AgentSDKProvider().summarize("sys", "user");

    expect(state.queryCalls[0].options).not.toHaveProperty("model");
  });

  it("createProvider passes the agent-sdk config model to the child", async () => {
    const provider = createProvider({
      provider: "agent-sdk",
      model: "claude-sonnet-5",
      maxTokens: 4096,
    });

    await provider.summarize("sys", "user");

    expect(state.queryCalls[0].options.model).toBe("claude-sonnet-5");
  });
});

describe("AgentSDKProvider recursion guard", () => {
  it.each([
    { result: null, isError: false },
    { result: { text: "unexpected" }, isError: false },
    { result: "request failed", isError: true },
  ])("keeps invalid SDK results out of summaries ($result, isError=$isError)", async ({ result, isError }) => {
    state.mockResult = result;
    state.isError = isError;
    await expect(new AgentSDKProvider().summarize("sys", "user")).resolves.toBe("");
    expect(state.queryCalls).toHaveLength(1);
  });

  it("concurrent summarize calls each return the SDK result (no empty siblings)", async () => {
    const provider = new AgentSDKProvider();

    const results = await Promise.all([
      provider.summarize("sys", "chunk 1"),
      provider.summarize("sys", "chunk 2"),
      provider.summarize("sys", "chunk 3"),
      provider.summarize("sys", "chunk 4"),
    ]);

    expect(results).toEqual([
      "<result>ok</result>",
      "<result>ok</result>",
      "<result>ok</result>",
      "<result>ok</result>",
    ]);
    expect(state.queryCalls.length).toBe(4);
    expect(state.queryCalls.map((c) => c.userPrompt)).toEqual([
      "chunk 1",
      "chunk 2",
      "chunk 3",
      "chunk 4",
    ]);
  });

  it("compress and summarize share the same guard scope without interfering", async () => {
    const provider = new AgentSDKProvider();

    const [a, b, c] = await Promise.all([
      provider.summarize("sys", "s1"),
      provider.compress("sys", "c1"),
      provider.summarize("sys", "s2"),
    ]);

    expect(a).toBe("<result>ok</result>");
    expect(b).toBe("<result>ok</result>");
    expect(c).toBe("<result>ok</result>");
    expect(state.queryCalls.length).toBe(3);
  });

  it("marks only the SDK child and preserves its inherited environment", async () => {
    state.mockResult = () => {
      expect(process.env.AGENTMEMORY_SDK_CHILD).toBeUndefined();
      return "ok";
    };
    await new AgentSDKProvider().summarize("sys", "user");
    expect(state.queryCalls[0]).toMatchObject({ childMarker: "1", inheritsPath: true });
    expect(process.env.AGENTMEMORY_SDK_CHILD).toBeUndefined();
  });

  it("keeps a pre-existing parent marker unchanged even when the SDK fails", async () => {
    vi.stubEnv("AGENTMEMORY_SDK_CHILD", "previous");
    state.mockResult = () => {
      expect(process.env.AGENTMEMORY_SDK_CHILD).toBe("previous");
      throw new Error("provider unavailable");
    };
    await expect(new AgentSDKProvider().compress("sys", "user")).rejects.toThrow("provider unavailable");
    expect(state.queryCalls[0].childMarker).toBe("1");
    expect(process.env.AGENTMEMORY_SDK_CHILD).toBe("previous");
  });

  it("does not mark unrelated work while multiple SDK children are active", async () => {
    const provider = new AgentSDKProvider();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    state.mockResult = async () => { await barrier; return "ok"; };
    const pending = Promise.all([provider.summarize("a", "x"), provider.compress("b", "y")]);
    try {
      await vi.waitFor(() => expect(state.queryCalls).toHaveLength(2));
      expect(process.env.AGENTMEMORY_SDK_CHILD).toBeUndefined();
      expect(state.queryCalls.map(call => call.childMarker)).toEqual(["1", "1"]);
    } finally {
      release();
      await pending;
    }
    expect(process.env.AGENTMEMORY_SDK_CHILD).toBeUndefined();
  });

  it("genuine re-entry (an inner call inside the same async tree) still degrades to empty", async () => {
    const provider = new AgentSDKProvider();
    let innerResult = "not-set";

    state.mockResult = async (_sys, _user) => {
      // Simulate the SDK callback re-entering the provider while the
      // outer call is still active. The ALS frame is active here, so
      // the inner call must return "" to break the recursion.
      innerResult = await provider.summarize("sys-inner", "user-inner");
      return "<result>outer</result>";
    };

    const outer = await provider.summarize("sys", "user");
    expect(outer).toBe("<result>outer</result>");
    expect(innerResult).toBe("");
  });
});
