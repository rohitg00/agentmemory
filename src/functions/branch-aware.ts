import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { Session } from "../types.js";
import { publicSession } from "../types.js";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function execAsync(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: 5000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}

function canonicalPath(path: string): string {
  let current = path;
  const missing: string[] = [];
  while (true) {
    try {
      const existing = realpathSync.native(current);
      return missing.length ? join(existing, ...missing.reverse()) : existing;
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || !isAbsolute(current)) return path;
      const parent = dirname(current);
      if (parent === current) return path;
      missing.push(basename(current));
      current = parent;
    }
  }
}

export function registerBranchAwareFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::detect-worktree", 
    async (data: { cwd: string }) => {
      if (!data.cwd) {
        return { success: false, error: "cwd is required" };
      }

      try {
        const cwd = canonicalPath(data.cwd);
        const gitDir = resolve(cwd, await execAsync(
          "git",
          ["rev-parse", "--git-dir"],
          cwd,
        ));
        const commonDir = resolve(cwd, await execAsync(
          "git",
          ["rev-parse", "--git-common-dir"],
          cwd,
        ));
        const branch = await execAsync(
          "git",
          ["rev-parse", "--abbrev-ref", "HEAD"],
          cwd,
        ).catch(() => "detached");

        const topLevel = await execAsync(
          "git",
          ["rev-parse", "--show-toplevel"],
          cwd,
        );

        const isWorktree = gitDir !== commonDir;
        const mainRepoRoot = isWorktree ? resolve(commonDir, "..") : topLevel;

        return {
          success: true,
          isWorktree,
          branch,
          topLevel,
          mainRepoRoot,
          gitDir,
          commonDir,
        };
      } catch {
        return {
          success: true,
          isWorktree: false,
          branch: null,
          topLevel: data.cwd,
          mainRepoRoot: data.cwd,
          gitDir: null,
          commonDir: null,
        };
      }
    },
  );

  sdk.registerFunction("mem::list-worktrees", 
    async (data: { cwd: string }) => {
      if (!data.cwd) {
        return { success: false, error: "cwd is required" };
      }

      try {
        const output = await execAsync(
          "git",
          ["worktree", "list", "--porcelain"],
          data.cwd,
        );

        const worktrees: Array<{
          path: string;
          head: string;
          branch: string;
          bare: boolean;
        }> = [];

        const blocks = output.split("\n\n").filter(Boolean);
        for (const block of blocks) {
          const lines = block.split("\n");
          const wt: { path: string; head: string; branch: string; bare: boolean } = {
            path: "",
            head: "",
            branch: "",
            bare: false,
          };
          for (const line of lines) {
            if (line.startsWith("worktree ")) wt.path = line.slice(9);
            else if (line.startsWith("HEAD ")) wt.head = line.slice(5);
            else if (line.startsWith("branch "))
              wt.branch = line.slice(7).replace("refs/heads/", "");
            else if (line === "bare") wt.bare = true;
          }
          if (wt.path) worktrees.push(wt);
        }

        return { success: true, worktrees };
      } catch {
        return { success: true, worktrees: [] };
      }
    },
  );

  sdk.registerFunction("mem::branch-sessions", 
    async (data: { cwd: string; branch?: string }) => {
      if (!data.cwd) {
        return { success: false, error: "cwd is required" };
      }

      const worktreeInfo = await sdk.trigger<
        { cwd: string },
        {
          success: boolean;
          isWorktree: boolean;
          mainRepoRoot: string;
          topLevel: string;
          branch: string | null;
        }
      >({ function_id: "mem::detect-worktree", payload: { cwd: data.cwd } });

      const projectRoot = worktreeInfo.mainRepoRoot || data.cwd;
      const checkoutRoot = worktreeInfo.branch === null
        ? null
        : canonicalPath(worktreeInfo.isWorktree ? worktreeInfo.topLevel : projectRoot);
      const branch = data.branch || worktreeInfo.branch;

      const sessions = await kv.list<Session>(KV.sessions);

      const matching = sessions.filter((s) => {
        if (!worktreeInfo.isWorktree) {
          if (s.project === projectRoot || s.cwd === projectRoot) return true;
          if (s.cwd.startsWith(projectRoot + "/")) return true;
        }
        if (checkoutRoot === null || !isAbsolute(s.cwd)) return false;
        const path = relative(checkoutRoot, canonicalPath(s.cwd));
        return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
      });

      matching.sort(
        (a, b) =>
          new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
      );

      return {
        success: true,
        sessions: matching.map(publicSession),
        projectRoot,
        branch,
        isWorktree: worktreeInfo.isWorktree,
      };
    },
  );
}
