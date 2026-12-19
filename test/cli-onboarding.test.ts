import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const prompts = vi.hoisted(() => ({
  note: vi.fn(),
  multiselect: vi.fn(async () => {
    throw new Error("interactive multiselect should not run in non-TTY onboarding");
  }),
  select: vi.fn(async () => {
    throw new Error("interactive select should not run in non-TTY onboarding");
  }),
  confirm: vi.fn(async () => true),
  isCancel: vi.fn(() => false),
  cancel: vi.fn(),
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    step: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@clack/prompts", () => prompts);
vi.mock("../src/cli/connect/index.js", () => ({
  ADAPTERS: [],
  resolveAdapter: vi.fn(),
  runAdapter: vi.fn(),
}));

const ORIGINAL_HOME = process.env["HOME"];
const ORIGINAL_USERPROFILE = process.env["USERPROFILE"];
const stdinTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stdoutTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

let sandboxHome: string;

function setTTY(value: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value, configurable: true });
}

function restoreTTY(): void {
  if (stdinTtyDescriptor) Object.defineProperty(process.stdin, "isTTY", stdinTtyDescriptor);
  else delete (process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY;
  if (stdoutTtyDescriptor) Object.defineProperty(process.stdout, "isTTY", stdoutTtyDescriptor);
  else delete (process.stdout as NodeJS.WriteStream & { isTTY?: boolean }).isTTY;
}

async function freshOnboarding() {
  vi.resetModules();
  return await import("../src/cli/onboarding.js");
}

describe("cli onboarding", () => {
  beforeEach(() => {
    sandboxHome = mkdtempSync(join(tmpdir(), "agentmemory-onboarding-"));
    process.env["HOME"] = sandboxHome;
    process.env["USERPROFILE"] = sandboxHome;
    setTTY(false);
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreTTY();
    if (ORIGINAL_HOME === undefined) delete process.env["HOME"];
    else process.env["HOME"] = ORIGINAL_HOME;
    if (ORIGINAL_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIGINAL_USERPROFILE;
    vi.unstubAllEnvs();
    rmSync(sandboxHome, { recursive: true, force: true });
  });

  it("does not prompt and records default preferences when onboarding runs without a TTY", async () => {
    const { runOnboarding } = await freshOnboarding();

    const result = await runOnboarding();

    expect(result).toEqual({ agents: [], provider: null });
    expect(prompts.multiselect).not.toHaveBeenCalled();
    expect(prompts.select).not.toHaveBeenCalled();
    expect(prompts.confirm).not.toHaveBeenCalled();

    const preferencesPath = join(sandboxHome, ".agentmemory", "preferences.json");
    expect(existsSync(preferencesPath)).toBe(true);
    const preferences = JSON.parse(readFileSync(preferencesPath, "utf-8"));
    expect(preferences).toMatchObject({
      schemaVersion: 1,
      lastAgent: null,
      lastAgents: [],
      lastProvider: null,
      skipSplash: true,
    });
    expect(typeof preferences.firstRunAt).toBe("string");
  });

  it("ends with the step an agent still needs", async () => {
    setTTY(true);
    vi.stubEnv("CI", "");
    prompts.multiselect.mockResolvedValueOnce(["rex", "cursor"] as never);
    prompts.select.mockResolvedValue("skip" as never);
    const { runOnboarding } = await freshOnboarding();
    const { resolveAdapter, runAdapter } = await import("../src/cli/connect/index.js");
    vi.mocked(resolveAdapter).mockImplementation((name) => ({ name }) as never);
    vi.mocked(runAdapter).mockImplementation(async (adapter) =>
      ({ kind: "installed", ...(adapter.name === "rex" && { next: "In a Rex terminal, run `rex config reload`." }) }));

    await runOnboarding();

    const [summary] = prompts.note.mock.calls.find(([, title]) => title === "wire summary")!;
    expect(summary.split("\n")).toEqual(["Wired: rex, cursor.", "In a Rex terminal, run `rex config reload`."]);
  });

  it("keeps a provider off that somebody skipped, also for the worker that starts next", async () => {
    setTTY(true);
    vi.stubEnv("CI", "");
    vi.stubEnv("AGENTMEMORY_LLM_PROVIDER", undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const envFile = join(sandboxHome, ".agentmemory", ".env");
    mkdirSync(dirname(envFile), { recursive: true });
    writeFileSync(envFile, "AGENTMEMORY_LLM_PROVIDER=anthropic\nANTHROPIC_API_KEY=sk-ant-real-key-value\n");
    prompts.multiselect.mockResolvedValueOnce([] as never);
    prompts.select.mockResolvedValue("skip" as never);
    const { runOnboarding } = await freshOnboarding();
    const { hydrateProcessEnvFromFile } = await import("../src/config.js");
    hydrateProcessEnvFromFile();
    expect(process.env["AGENTMEMORY_LLM_PROVIDER"]).toBe("anthropic");
    await runOnboarding();
    hydrateProcessEnvFromFile();
    expect(process.env["AGENTMEMORY_LLM_PROVIDER"]).toBeUndefined();
  });

  it.each([
    ["stays off", undefined, "LLM summaries and compression stay off."],
    ["still runs on the Claude Agent SDK", "true", "the Claude Agent SDK writes summaries"],
  ])("says whether the LLM %s without a provider", async (_, allowed, text) => {
    setTTY(true);
    vi.stubEnv("CI", "");
    vi.stubEnv("AGENTMEMORY_ALLOW_AGENT_SDK", allowed);
    for (const key of Object.keys(process.env).filter((name) => /_API_KEY$|^AGENTMEMORY_LLM_PROVIDER$/.test(name))) vi.stubEnv(key, undefined);
    prompts.multiselect.mockResolvedValueOnce([] as never);
    prompts.select.mockResolvedValue("skip" as never);
    const { runOnboarding } = await freshOnboarding();
    await runOnboarding();
    vi.unstubAllEnvs();
    expect(prompts.note.mock.calls.find(([, title]) => title === "ready")![0]).toContain(text);
  });
});
