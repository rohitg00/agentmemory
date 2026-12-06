import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { installIiiArchive } from "../../../src/cli/engine-install.js";
import { III_PINNED_VERSION } from "../../../src/version.js";
import { enginePath, repositoryRoot } from "../fingerprint.js";

export function prepareBeamEngine(offline: boolean): void {
  if (process.env.AGENTMEMORY_EVAL_III) return;
  const installed = enginePath();
  if (existsSync(installed) && execFileSync(installed, ["--version"], { encoding: "utf8" }).trim() === III_PINNED_VERSION) return;
  const cache = join(repositoryRoot, "eval/data/beam/engine", III_PINNED_VERSION);
  const binPath = join(cache, "iii");
  if (!existsSync(binPath)) {
    if (offline) throw new Error("BEAM --offline needs a cached iii engine or AGENTMEMORY_EVAL_III");
    const arch = { x64: "x86_64", arm64: "aarch64" }[process.arch as "x64" | "arm64"];
    const target = process.platform === "darwin" ? "apple-darwin" : process.platform === "linux" ? "unknown-linux-gnu" : null;
    if (!arch || !target) throw new Error("Set AGENTMEMORY_EVAL_III to the pinned iii binary for your platform");
    const asset = "iii-" + arch + "-" + target + ".tar.gz";
    const releaseUrl = "https://github.com/iii-hq/iii/releases/download/iii/v" + III_PINNED_VERSION + "/" + asset;
    mkdirSync(cache, { recursive: true });
    const binDir = mkdtempSync(join(cache, "install-"));
    const staged = join(binDir, "iii");
    try {
      const result = installIiiArchive({ sh: "sh", version: III_PINNED_VERSION, asset, releaseUrl, binDir, binPath: staged });
      if (!result.ok) throw new Error("Cannot install pinned iii: " + result.detail);
      renameSync(staged, binPath);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  }
  process.env.AGENTMEMORY_EVAL_III = binPath;
}
