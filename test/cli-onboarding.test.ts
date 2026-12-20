import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  // Runs setup on a file that names Anthropic and has both keys. Returns the provider of the worker that starts next.
  async function providerAfterSetup(envFile: string, choice: string, line = "AGENTMEMORY_LLM_PROVIDER=anthropic"): Promise<string | undefined> {
    setTTY(true);
    vi.stubEnv("CI", "");
    for (const key of ["AGENTMEMORY_LLM_PROVIDER", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) vi.stubEnv(key, undefined);
    if (!existsSync(envFile)) {
      mkdirSync(dirname(envFile), { recursive: true });
      writeFileSync(envFile, `${line}\nANTHROPIC_API_KEY=real-key-a\nOPENAI_API_KEY=real-key-b\n`);
    }
    prompts.multiselect.mockResolvedValueOnce([] as never);
    prompts.select.mockResolvedValue(choice as never);
    const { runOnboarding } = await freshOnboarding();
    const { hydrateProcessEnvFromFile } = await import("../src/config.js");
    hydrateProcessEnvFromFile();
    await runOnboarding();
    hydrateProcessEnvFromFile();
    return process.env["AGENTMEMORY_LLM_PROVIDER"] || undefined;
  }
  const defaultEnvFile = () => join(sandboxHome, ".agentmemory", ".env");

  it("starts the worker with the provider that somebody chose, not with the one from before", async () => {
    expect(await providerAfterSetup(defaultEnvFile(), "skip")).toBeUndefined();
    expect(await providerAfterSetup(defaultEnvFile(), "openai")).toBe("openai");
    expect(await providerAfterSetup(defaultEnvFile(), "skip")).toBeUndefined();
    expect(readFileSync(defaultEnvFile(), "utf-8")).toMatch(/^ANTHROPIC_API_KEY=real-key-a\nOPENAI_API_KEY=real-key-b\n(?!.*LLM_PROVIDER)/s);
  });

  it("removes a provider that was set with export", async () => {
    await providerAfterSetup(defaultEnvFile(), "skip", "export AGENTMEMORY_LLM_PROVIDER=anthropic");
    expect(readFileSync(defaultEnvFile(), "utf-8")).not.toContain("AGENTMEMORY_LLM_PROVIDER");
  });

  it("edits the settings file that AGENTMEMORY_ENV_FILE names", async () => {
    const envFile = join(sandboxHome, "custom", "settings.env");
    vi.stubEnv("AGENTMEMORY_ENV_FILE", envFile);
    expect(await providerAfterSetup(envFile, "skip")).toBeUndefined();
    expect(readFileSync(envFile, "utf-8")).not.toContain("AGENTMEMORY_LLM_PROVIDER");
    expect(existsSync(defaultEnvFile())).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps a skipped provider out of this run when the file cannot be changed", async () => {
    const dir = dirname(defaultEnvFile());
    mkdirSync(dir, { recursive: true });
    writeFileSync(defaultEnvFile(), "AGENTMEMORY_LLM_PROVIDER=anthropic\nANTHROPIC_API_KEY=real-key-a\n", { mode: 0o400 });
    expect(await providerAfterSetup(defaultEnvFile(), "skip")).toBeUndefined();
    const summary = prompts.note.mock.calls.find(([, title]) => title === "ready")![0];
    expect(summary).toContain("Delete that line");
    expect(summary).toContain(`! Could not change ${defaultEnvFile()}`);
    chmodSync(defaultEnvFile(), 0o600);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("uses a chosen provider in this run when the file cannot be made", async () => {
    const dir = join(sandboxHome, "locked");
    mkdirSync(dir, { mode: 0o500 });
    vi.stubEnv("AGENTMEMORY_ENV_FILE", join(dir, "settings.env"));
    setTTY(true);
    vi.stubEnv("CI", "");
    vi.stubEnv("AGENTMEMORY_LLM_PROVIDER", "anthropic");
    prompts.multiselect.mockResolvedValueOnce([] as never);
    prompts.select.mockResolvedValue("openai" as never);
    const { runOnboarding } = await freshOnboarding();
    await runOnboarding();
    expect(process.env["AGENTMEMORY_LLM_PROVIDER"]).toBe("openai");
    chmodSync(dir, 0o700);
  });

  it.each([
    ["stays off", undefined, "", "LLM summaries and compression stay off."],
    ["still runs on the Claude Agent SDK", "true", "", "the Claude Agent SDK writes summaries"],
    ["runs on the Claude Agent SDK that only the settings file allows", undefined, "AGENTMEMORY_ALLOW_AGENT_SDK=true\n", "the Claude Agent SDK writes summaries"],
  ])("says whether the LLM %s without a provider", async (_, allowed, inFile, text) => {
    setTTY(true);
    vi.stubEnv("CI", "");
    vi.stubEnv("AGENTMEMORY_ALLOW_AGENT_SDK", allowed);
    mkdirSync(dirname(defaultEnvFile()), { recursive: true });
    writeFileSync(defaultEnvFile(), `AGENTMEMORY_LLM_PROVIDER=anthropic\n${inFile}`);
    for (const key of Object.keys(process.env).filter((name) => /_API_KEY$|^AGENTMEMORY_LLM_PROVIDER$/.test(name))) vi.stubEnv(key, undefined);
    prompts.multiselect.mockResolvedValueOnce([] as never);
    prompts.select.mockResolvedValue("skip" as never);
    const { runOnboarding } = await freshOnboarding();
    await runOnboarding();
    vi.unstubAllEnvs();
    expect(prompts.note.mock.calls.find(([, title]) => title === "ready")![0]).toContain(text);
  });
});
