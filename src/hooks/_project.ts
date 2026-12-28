import { execSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

// Resolution order: AGENTMEMORY_PROJECT_NAME env → the cwd's git repository → the directory the session started in → cwd basename.
// The cwd follows the agent's cd, so without the third step a scratch folder would become a project of its own.
export function resolveProject(cwd?: string, gitEnv?: NodeJS.ProcessEnv): string {
  const explicit = process.env["AGENTMEMORY_PROJECT_NAME"];
  if (explicit && explicit.trim()) return explicit.trim();
  const dir = cwd && cwd.trim() ? cwd : process.cwd();
  const startDir = sessionStartDir();
  return repositoryName(dir, gitEnv) ?? (startDir && repositoryName(startDir, gitEnv)) ?? basename(startDir ?? dir);
}

export function sessionStartDir(): string | undefined {
  return [process.env["DEVIN_PROJECT_DIR"], process.env["CLAUDE_PROJECT_DIR"]].find((dir) => dir?.trim());
}

function repositoryName(dir: string, env?: NodeJS.ProcessEnv): string | undefined {
  try {
    const [top, gitDir, commonDir] = execSync(
      "git rev-parse --show-toplevel --git-dir --git-common-dir",
      {
        cwd: dir,
        env,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 500,
      },
    )
      .toString()
      .trim()
      .split(/\r?\n/);
    if (top) return basename(repositoryRoot(dir, top, gitDir, commonDir));
  } catch {}
  return undefined;
}

function repositoryRoot(dir: string, top: string, gitDir?: string, commonDir?: string): string {
  if (!gitDir || !commonDir) return top;
  const physical = realpathSync(dir);
  const common = resolve(physical, commonDir);
  if (resolve(physical, gitDir) === common || basename(common) !== ".git") return top;
  return dirname(common);
}

export function hookCwd(data: Record<string, unknown> | null | undefined): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  if (typeof data.cwd === "string" && data.cwd.trim()) return data.cwd;
  const roots = data.workspace_roots;
  if (Array.isArray(roots)) {
    for (const root of roots) {
      if (typeof root === "string" && root.trim()) return root;
    }
  }
  return sessionStartDir();
}

// For the server. Its environment can still name the session it was started from, so only the path counts.
export function projectOfPath(path: string): string {
  return process.env["AGENTMEMORY_PROJECT_NAME"]?.trim() || (repositoryName(path) ?? basename(path));
}
