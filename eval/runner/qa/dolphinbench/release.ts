import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installIiiArchive } from "../../../../src/cli/engine-install.js";
import { III_PINNED_VERSION } from "../../../../src/version.js";
import { enginePath, fileDigest, repositoryRoot } from "../../fingerprint.js";

export const RELEASE_URL = "https://github.com/mem0ai/dolphinbench";
export const RELEASE_REVISION = "81cb6f8405b40a9e76089cef650806a80af06ea2";
export const RELEASE_MANIFEST_SHA256 = "40107f293243a6cb3941c16e75ce2e3495ed31c68a1015b8537efeb8dfec2ae9";
export const CACHE = join(repositoryRoot, "eval/data/dolphinbench");
const RELEASE_DIRECTORIES = ["authoring", "construction", "examples", "graders", "harness", "mock_mcp", "registry", "tests"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

export function verifyRelease(path: string) {
  if (git(path, "rev-parse", "HEAD") !== RELEASE_REVISION ||
      git(path, "status", "--porcelain", "--untracked-files=all")) {
    throw new Error("Expected a clean pinned DolphinBench checkout at " + path);
  }
  const sha256 = fileDigest(join(path, "manifest.json"));
  if (sha256 !== RELEASE_MANIFEST_SHA256) throw new Error("DolphinBench release manifest SHA256 mismatch");
  return { url: RELEASE_URL, revision: RELEASE_REVISION, file: "manifest.json", sha256 };
}

export function ensureRelease() {
  const path = join(CACHE, RELEASE_REVISION);
  if (!existsSync(path)) {
    mkdirSync(CACHE, { recursive: true });
    const staging = mkdtempSync(join(CACHE, "download-"));
    try {
      git(staging, "init", "--quiet");
      git(staging, "fetch", "--quiet", "--depth=1", RELEASE_URL + ".git", RELEASE_REVISION);
      git(staging, "sparse-checkout", "set", "--cone", ...RELEASE_DIRECTORIES);
      git(staging, "checkout", "--quiet", "--detach", "FETCH_HEAD");
      verifyRelease(staging);
      renameSync(staging, path);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  return { path, dataset: verifyRelease(path) };
}

export function ensurePython(release: string): string {
  const venv = join(CACHE, "python-" + RELEASE_REVISION);
  const ready = join(venv, ".ready");
  const python = join(venv, "bin/python");
  if (!existsSync(ready)) {
    execFileSync("python3", ["-m", "venv", venv], { stdio: "inherit" });
    execFileSync(python, ["-m", "pip", "--disable-pip-version-check", "install", "-q", "-r", join(release, "requirements.txt")],
      { stdio: "inherit" });
    writeFileSync(ready, "");
  }
  return python;
}

function isPinnedEngine(path: string): boolean {
  try {
    return execFileSync(path, ["--version"], { encoding: "utf8", timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"] }).trim() === III_PINNED_VERSION;
  } catch {
    return false;
  }
}

export function ensureEngine(cache = CACHE): void {
  if (process.env.AGENTMEMORY_EVAL_III || isPinnedEngine(enginePath())) return;
  const target = (process.platform === "darwin" ? "apple-darwin" :
    process.platform === "linux" ? "unknown-linux-gnu" : null);
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : null;
  if (!target || !arch) throw new Error("DolphinBench live evaluation requires Linux or macOS on x64/arm64");
  const asset = "iii-" + arch + "-" + target + ".tar.gz";
  const binPath = join(cache, "iii-" + III_PINNED_VERSION, "iii");
  if (!isPinnedEngine(binPath)) {
    const result = installIiiArchive({ sh: "sh", version: III_PINNED_VERSION, asset,
      releaseUrl: "https://github.com/iii-hq/iii/releases/download/iii/v" + III_PINNED_VERSION + "/" + asset,
      binPath, binDir: dirname(binPath) });
    if (!result.ok) throw new Error("Could not install pinned iii-engine: " + result.detail);
  }
  process.env.AGENTMEMORY_EVAL_III = binPath;
}
