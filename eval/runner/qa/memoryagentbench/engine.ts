import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { installIiiArchive } from "../../../../src/cli/engine-install.js";
import { III_PINNED_VERSION } from "../../../../src/version.js";
import { enginePath } from "../../fingerprint.js";

function version(path: string): string | null {
  const result = spawnSync(path, ["--version"], { encoding: "utf8", timeout: 5_000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function prepareMabEngine(): string {
  const installed = resolve(enginePath());
  const installedVersion = version(installed);
  if (installedVersion === III_PINNED_VERSION) return installed;
  if (process.env.AGENTMEMORY_EVAL_III !== undefined) {
    throw new Error("AGENTMEMORY_EVAL_III must point to iii " + III_PINNED_VERSION +
      "; got " + (installedVersion || "no usable version") + " at " + installed);
  }
  const binDir = join(dirname(installed), "eval-iii-" + III_PINNED_VERSION);
  const binPath = join(binDir, "iii");
  if (version(binPath) === III_PINNED_VERSION) return binPath;
  const arch = { x64: "x86_64", arm64: "aarch64", arm: "armv7" }[process.arch as string];
  const target = process.platform === "darwin" ? "apple-darwin"
    : process.platform === "linux" ? "unknown-linux-" + (process.arch === "arm" ? "gnueabihf" : "gnu") : null;
  if (!arch || !target) throw new Error("The live benchmark requires a supported POSIX iii-engine binary");
  const asset = "iii-" + arch + "-" + target + ".tar.gz";
  const releaseUrl = "https://github.com/iii-hq/iii/releases/download/iii/v" + III_PINNED_VERSION + "/" + asset;
  const result = installIiiArchive({ sh: "sh", releaseUrl, version: III_PINNED_VERSION, asset, binDir, binPath });
  if (!result.ok) throw new Error("Could not install the pinned iii-engine: " + result.detail);
  if (version(binPath) !== III_PINNED_VERSION) throw new Error("Installed evaluation binary is not iii " + III_PINNED_VERSION);
  return binPath;
}
