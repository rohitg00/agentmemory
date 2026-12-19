import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export function globalInstallVersion(path = process.env["PATH"] ?? ""): string | undefined {
  for (const bin of path.split(delimiter).filter(Boolean)) {
    // npm keeps global packages beside the bin folder on Unix and inside it on Windows.
    for (const modules of [join(bin, "..", "lib", "node_modules"), join(bin, "node_modules")]) {
      try {
        const manifest = JSON.parse(readFileSync(join(modules, "@agentmemory", "agentmemory", "package.json"), "utf8"));
        if (typeof manifest.version === "string") return manifest.version;
      } catch {}
    }
  }
  return undefined;
}

// npx runs the global copy when a command names no version, however old that copy is.
export function outdatedGlobalInstall(current: string, path?: string): string | undefined {
  const installed = globalInstallVersion(path);
  const older = installed !== undefined && installed.localeCompare(current, "en", { numeric: true }) < 0;
  return older ? installed : undefined;
}
