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

// A pre-release such as 0.9.38-rc.1 comes before its release.
function isOlder(version: string, than: string): boolean {
  const [a, b] = [version, than].map((value) => /^([^-+]*)-?([^+]*)/.exec(value)!.slice(1));
  const compare = (x: string, y: string) => x.localeCompare(y, "en", { numeric: true });
  const numbers = compare(a[0], b[0]);
  if (numbers !== 0) return numbers < 0;
  if (!a[1] || !b[1]) return Boolean(a[1]) && !b[1];
  return compare(a[1], b[1]) < 0;
}

// npx runs the global copy when a command names no version, however old that copy is.
export function outdatedGlobalInstall(current: string, path?: string): string | undefined {
  const installed = globalInstallVersion(path);
  return installed !== undefined && isOlder(installed, current) ? installed : undefined;
}
