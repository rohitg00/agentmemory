import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  isCursorMetadataPath,
  isSystemPath,
  normalizePathSlashes,
  pathUnderHome,
  resolveWorkspace
} from '../src/hooks/cursor/workspace.js';

function removeFixture(path: string): void {
  // Windows may hold the working directory briefly after a Git probe exits.
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

// resolveWorkspace caches per session id, so every test needs a fresh one or
// it is served the previous run's answer instead of exercising its branch.
const sessionId = (label: string): string =>
  `${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// The last resort before "unknown" reads the environment. Tests that assert a
// payload was rejected have to blank it, or the developer's own shell (PWD)
// answers instead and the assertion passes for the wrong reason.
const ENV_KEYS = [
  'CURSOR_PROJECT_DIR',
  'CURSOR_WORKSPACE_ROOT',
  'CURSOR_WORKSPACE_FOLDER',
  'CURSOR_WORKSPACE_LABEL',
  'PWD',
  'VSCODE_CWD'
];

function withoutWorkspaceEnv<T>(fn: () => T): T {
  const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
  for (const k of ENV_KEYS) delete process.env[k];
  try {
    return fn();
  } finally {
    for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
  }
}

describe('cursor workspace resolver', () => {
  it.each(['//dev/projects/demo', '\\\\dev\\projects\\demo'])(
    'does not treat the UNC path %s as a POSIX system path',
    (path) => expect(isSystemPath(path)).toBe(false)
  );

  it('isCursorMetadataPath rejects substring false positives', () => {
    expect(isCursorMetadataPath('.cursor')).toBe(true);
    expect(isCursorMetadataPath('/foo/.cursor/bar')).toBe(true);
    expect(isCursorMetadataPath('C:\\Users\\me\\.cursor-backup')).toBe(false);
    expect(isCursorMetadataPath('/home/user/.cursor-workspace-clone')).toBe(false);
  });

  it('treats ~/.cursor/worktrees as real checkouts, not metadata', () => {
    // Cursor puts background-agent worktrees there. Classifying them as
    // metadata sends those sessions to whatever the transcript scan guesses.
    expect(isCursorMetadataPath('/home/me/.cursor/worktrees/myrepo-a1b2')).toBe(false);
    expect(isCursorMetadataPath('/home/me/.cursor/extensions')).toBe(true);
  });

  it('pathUnderHome requires a path-component boundary after HOME', () => {
    const home = normalizePathSlashes(process.env.HOME || process.env.USERPROFILE || '/home/alice');
    expect(pathUnderHome(home)).toBe(true);
    expect(pathUnderHome(`${home}/projects/agentmemory`)).toBe(true);
    expect(pathUnderHome(`${home}-backup`)).toBe(false);
  });

  it('uses workspace_roots when cwd is .cursor metadata', () => {
    const dir = mkdtempSync(join(tmpdir(), 'am-ws-'));
    try {
      const resolved = resolveWorkspace({
        session_id: sessionId('metadata-cwd'),
        workspace_roots: [normalizePathSlashes(dir)],
        cwd: '.cursor'
      });
      expect(resolved.project).toBe(basename(dir));
    } finally {
      removeFixture(dir);
    }
  });

  it('resolves a tool_input file path to its directory, outside $HOME', () => {
    // Doubles as the container case: on CI the temp dir is /tmp/... (POSIX
    // absolute, not under $HOME), which a HOME-only rule silently rejected --
    // the same way it rejects a Codespaces checkout under /workspaces.
    const dir = mkdtempSync(join(tmpdir(), 'am-ws-'));
    writeFileSync(join(dir, 'package.json'), '{}');
    try {
      const resolved = resolveWorkspace({
        session_id: sessionId('tool-input'),
        tool_input: { path: normalizePathSlashes(join(dir, 'package.json')) }
      });
      expect(resolved.project).toBe(basename(dir));
      expect(normalizePathSlashes(resolved.cwd)).toBe(normalizePathSlashes(dir));
    } finally {
      removeFixture(dir);
    }
  });

  it('never reports an OS directory as the project', () => {
    // A stray /usr/lib/... in tool_input must not produce a project "lib".
    const resolved = withoutWorkspaceEnv(() =>
      resolveWorkspace({
        session_id: sessionId('system-path'),
        tool_input: { path: '/usr/lib/node_modules/whatever.js' }
      })
    );
    expect(resolved.project).toBe('unknown-project');
  });

  it('never reports a tool metadata directory as the project', () => {
    // Sessions were landing under ".codex"; only ".cursor" used to be blocked.
    const home = process.env.HOME || process.env.USERPROFILE || tmpdir();
    const dotDir = join(home, `.am-test-dot-${Date.now()}`);
    mkdirSync(dotDir, { recursive: true });
    try {
      const resolved = withoutWorkspaceEnv(() =>
        resolveWorkspace({ session_id: sessionId('dot-dir'), cwd: normalizePathSlashes(dotDir) })
      );
      expect(resolved.project).toBe('unknown-project');
    } finally {
      removeFixture(dotDir);
    }
  });

  it('keeps a dot-named directory that is version controlled', () => {
    // ~/.dotfiles, ~/.emacs.d, ~/.config under chezmoi, and GitHub's own
    // convention of a repository named ".github" are all real projects people
    // open in an editor. What separates them from ~/.codex is not the leading
    // dot, it is that a human deliberately version controls them.
    const parent = mkdtempSync(join(tmpdir(), 'am-ws-'));
    const repo = join(parent, '.dotfiles');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
    try {
      const resolved = withoutWorkspaceEnv(() =>
        resolveWorkspace({
          session_id: sessionId('dot-repo'),
          workspace_roots: [normalizePathSlashes(repo)]
        })
      );
      expect(resolved.project).toBe('.dotfiles');
    } finally {
      removeFixture(parent);
    }
  });

  it('never reports the home directory as the project', () => {
    // An agent launched with no workspace reports $HOME, which used to become
    // a project named after the account -- 18 real sessions in one day filed
    // under "Andrew", cwd C:\Users\Andrew. Unless $HOME is itself a
    // repository, "no workspace" is the honest answer.
    const home = process.env.HOME || process.env.USERPROFILE;
    if (!home) return;
    const resolved = withoutWorkspaceEnv(() =>
      resolveWorkspace({ session_id: sessionId('home-cwd'), cwd: normalizePathSlashes(home) })
    );
    expect(resolved.project).toBe('unknown-project');
  });

  it('never reports a bare drive root as the project', () => {
    const resolved = withoutWorkspaceEnv(() =>
      resolveWorkspace({ session_id: sessionId('drive-root'), cwd: 'C:/' })
    );
    expect(resolved.project).toBe('unknown-project');
  });

  it('terminates on paths whose parent is itself', () => {
    // Regression: the ancestor walk used dirname() with only a `!== "/"`
    // guard, but dirname is a fixed point at every root -- dirname("//") is
    // "//", dirname("C:") is "C:". Any URL-shaped path ("//host/x", which the
    // transcript scan produces constantly) spun forever and hung the hook.
    const started = Date.now();
    for (const cwd of ['//', '//host/share/project', 'C:', 'D:/', '/']) {
      withoutWorkspaceEnv(() => resolveWorkspace({ session_id: sessionId('root-ish'), cwd }));
    }
    expect(Date.now() - started).toBeLessThan(10000);
  });

  it('ignores an IDE install directory', () => {
    const resolved = withoutWorkspaceEnv(() =>
      resolveWorkspace({
        session_id: sessionId('ide-install'),
        // VSCODE_CWD leaks this shape and used to yield the project "cursor".
        cwd: 'C:/Users/me/AppData/Local/Programs/cursor'
      })
    );
    expect(resolved.project).not.toBe('cursor');
  });

  it('drops a cached workspace that no longer exists', () => {
    const parent = mkdtempSync(join(tmpdir(), 'am-ws-'));
    const oldDir = join(parent, 'old-app');
    const newDir = join(parent, 'new-app');
    mkdirSync(oldDir);
    mkdirSync(newDir);
    const id = sessionId('moved');
    try {
      withoutWorkspaceEnv(() => {
        expect(resolveWorkspace({ session_id: id, workspace_roots: [oldDir] }).project).toBe('old-app');
        removeFixture(oldDir);
        expect(resolveWorkspace({ session_id: id, workspace_roots: [newDir] }).project).toBe('new-app');
      });
    } finally {
      removeFixture(parent);
    }
  });

  it('does not cache a workspace inferred from the launch directory', () => {
    const parent = mkdtempSync(join(tmpdir(), 'am-ws-'));
    const launchDir = join(parent, 'launch-dir');
    const realDir = join(parent, 'real-app');
    mkdirSync(launchDir);
    mkdirSync(realDir);
    const id = sessionId('pwd');
    try {
      withoutWorkspaceEnv(() => {
        process.env.PWD = launchDir;
        expect(resolveWorkspace({ session_id: id }).project).toBe('launch-dir');
        delete process.env.PWD;
        expect(resolveWorkspace({ session_id: id, workspace_roots: [realDir] }).project).toBe(
          'real-app'
        );
      });
    } finally {
      removeFixture(parent);
    }
  });

  it("uses Cursor's documented CURSOR_PROJECT_DIR", () => {
    const dir = mkdtempSync(join(tmpdir(), 'am-ws-'));
    try {
      const resolved = withoutWorkspaceEnv(() => {
        process.env.CURSOR_PROJECT_DIR = dir;
        return resolveWorkspace({ session_id: sessionId('project-dir') });
      });
      expect(resolved.project).toBe(basename(dir));
    } finally {
      removeFixture(dir);
    }
  });
});


describe('cursor workspace cache and aliases', () => {
  let home: string;
  let cachePath: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'am-cursor-cache-'));
    cachePath = join(home, '.cursor/hooks/.agentmemory-session-cache.json');
    mkdirSync(join(home, '.cursor/hooks'), { recursive: true });
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    for (const key of ENV_KEYS) vi.stubEnv(key, '');
    vi.stubEnv('AGENTMEMORY_PROJECT_NAME', ''); vi.resetModules();
  });
  afterEach(() => { vi.unstubAllEnvs(); removeFixture(home); });

  it.skipIf(process.platform !== 'linux').each([
    ['cwd', { cwd: '/usr/bin' }],
    ['workspace_roots', { workspace_roots: ['/usr/bin'] }],
    ['workspace_roots (top-level OS directory)', { workspace_roots: ['/usr'] }],
    ['tool_input', { tool_input: { path: '/usr/bin' } }],
  ])('rejects and does not cache an OS directory reported in %s', async (_field, data) => {
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    const reported = resolveWorkspace({ session_id: 'system', ...data });
    const followUp = resolveWorkspace({ session_id: 'system' });

    expect([reported.project, followUp.project, existsSync(cachePath)]).toEqual([
      'unknown-project', 'unknown-project', false,
    ]);
  });

  it.skipIf(process.platform !== 'linux')('ignores a previously cached OS directory', async () => {
    const workspace = join(home, 'project');
    mkdirSync(workspace);
    writeFileSync(cachePath, JSON.stringify({
      session: { project: 'bin', cwd: '/usr/bin', updatedAt: new Date().toISOString() },
    }));
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');

    expect(resolveWorkspace({ session_id: 'session', workspace_roots: [workspace] })).toEqual({
      project: 'project', cwd: workspace,
    });
    expect(resolveWorkspace({ session_id: 'session' }).cwd).toBe(workspace);
  });

  it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/../share'))('rejects and does not cache an OS directory reached via a symlink', async () => {
    const bin = join(home, 'bin');
    symlinkSync('/usr/bin', bin, 'dir');
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    const reported = resolveWorkspace({ session_id: 'symlink', tool_input: { path: `${bin}/../share` } });
    const followUp = resolveWorkspace({ session_id: 'symlink' });

    expect([reported.project, followUp.project, existsSync(cachePath)]).toEqual([
      'unknown-project', 'unknown-project', false,
    ]);
  });

  it.skipIf(process.platform !== 'linux')('requires explicit workspace evidence for a Git checkout under a system prefix', async ({ skip }) => {
    vi.stubEnv('TMPDIR', home);
    let repo: string;
    try {
      repo = mkdtempSync('/var/tmp/am-cursor-repo-');
    } catch (error) {
      if (['ENOENT', 'EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        skip('/var/tmp is unavailable');
      }
      throw error;
    }
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const file = join(repo, 'config.json');
      writeFileSync(file, '{}');
      const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
      const reported = resolveWorkspace({ session_id: 'tool-checkout', tool_input: { path: file } });
      const followUp = resolveWorkspace({ session_id: 'tool-checkout' });
      expect([reported.project, followUp.project, existsSync(cachePath)]).toEqual([
        'unknown-project', 'unknown-project', false,
      ]);

      const expected = { project: basename(repo), cwd: repo };
      expect(resolveWorkspace({ session_id: 'checkout', workspace_roots: [repo] })).toEqual(expected);
      expect(resolveWorkspace({ session_id: 'checkout' })).toEqual(expected);
      expect(resolveWorkspace({ session_id: 'cwd-checkout', cwd: repo })).toEqual(expected);
    } finally {
      removeFixture(repo);
    }
  });

  async function withLockHolder(workspace: string, whileLocked?: () => void) {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const [cachePath, workspace] = process.argv.slice(1);
      const writeFileSync = fs.writeFileSync;
      fs.writeFileSync = (path, ...args) => {
        if (typeof path === 'string' && path.startsWith(cachePath + '.') && path.endsWith('.tmp')) {
          console.log('locked');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
        }
        return writeFileSync(path, ...args);
      };
      syncBuiltinESMExports();
      const { resolveWorkspace } = await import(${JSON.stringify(new URL('../src/hooks/cursor/workspace.ts', import.meta.url).href)});
      resolveWorkspace({ session_id: 'holder', workspace_roots: [workspace] });
    `, cachePath, workspace], { stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    try {
      const [ready] = await Promise.race([once(child.stdout, 'data'), closed]);
      expect(String(ready).trim()).toBe('locked');
      expect(existsSync(cachePath + '.lock')).toBe(true);
      whileLocked?.();
    } finally {
      child.kill('SIGKILL');
      const [, signal] = await closed;
      expect(signal).toBe('SIGKILL');
    }
  }

  it('recovers the cache when the hook holding the write lock is killed', async () => {
    const workspace = join(home, 'project');
    mkdirSync(workspace);
    await withLockHolder(workspace);

    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    expect(resolveWorkspace({ session_id: 'next', workspace_roots: [workspace] }).project).toBe('project');
    expect(resolveWorkspace({ session_id: 'next' }).project).toBe('project');
    expect(existsSync(cachePath + '.lock')).toBe(false);
  });

  it('does not take the cache lock from a live writer', async () => {
    const workspace = join(home, 'project');
    mkdirSync(workspace);
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    await withLockHolder(workspace, () => {
      expect(resolveWorkspace({ session_id: 'contender', workspace_roots: [workspace] }).project).toBe('project');
      expect(resolveWorkspace({ session_id: 'contender' }).project).toBe('unknown-project');
      expect(existsSync(cachePath + '.lock')).toBe(true);
    });
  });

  it('recovers an expired cache lock even if its PID is live', async () => {
    const workspace = join(home, 'project');
    mkdirSync(workspace);
    const lockPath = cachePath + '.lock';
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, `${process.pid}-${Date.now() - 60000}-reused`), '');

    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    resolveWorkspace({ session_id: 'next', workspace_roots: [workspace] });
    expect(resolveWorkspace({ session_id: 'next' }).project).toBe('project');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('does not overwrite a newer cache after its lock is reclaimed', () => {
    const workspace = join(home, 'project');
    mkdirSync(workspace);
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { join } from 'node:path';
      const [cachePath, workspace] = process.argv.slice(1);
      const lockPath = cachePath + '.lock';
      const { resolveWorkspace } = await import(${JSON.stringify(new URL('../src/hooks/cursor/workspace.ts', import.meta.url).href)});
      const writeFileSync = fs.writeFileSync;
      fs.writeFileSync = (path, ...args) => {
        if (typeof path === 'string' && path.startsWith(cachePath + '.') && path.endsWith('.tmp')) {
          fs.writeFileSync = writeFileSync;
          syncBuiltinESMExports();
          fs.unlinkSync(join(lockPath, fs.readdirSync(lockPath)[0]));
          resolveWorkspace({ session_id: 'newer', workspace_roots: [workspace] });
        }
        return writeFileSync(path, ...args);
      };
      syncBuiltinESMExports();
      resolveWorkspace({ session_id: 'evicted', workspace_roots: [workspace] });
    `, cachePath, workspace]);

    const cache = JSON.parse(readFileSync(cachePath, 'utf8'));
    expect(cache.newer?.cwd).toBe(workspace);
    expect(cache).not.toHaveProperty('evicted');
  });

  it('recovers an old empty cache lock left by a previous version', async () => {
    const workspace = join(home, 'project');
    mkdirSync(workspace);
    const lockPath = cachePath + '.lock';
    writeFileSync(lockPath, '');
    const past = new Date(Date.now() - 60000);
    utimesSync(lockPath, past, past);

    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    resolveWorkspace({ session_id: 'next', workspace_roots: [workspace] });
    expect(resolveWorkspace({ session_id: 'next' }).project).toBe('project');
    expect(existsSync(lockPath)).toBe(false);
  });

  it.each(process.platform === 'win32' ? ['ENOTDIR', 'EPERM', 'EACCES'] : ['ENOTDIR'])(
    'retries if a cache lock disappears after rename reports %s', code => {
      const workspace = join(home, 'project');
      mkdirSync(workspace);
      const project = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const [lockPath, workspace, code] = process.argv.slice(1);
        const renameSync = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (to === lockPath) {
            fs.renameSync = renameSync;
            syncBuiltinESMExports();
            throw Object.assign(new Error(code), { code });
          }
          return renameSync(from, to);
        };
        syncBuiltinESMExports();
        const { resolveWorkspace } = await import(${JSON.stringify(new URL('../src/hooks/cursor/workspace.ts', import.meta.url).href)});
        resolveWorkspace({ session_id: 'next', workspace_roots: [workspace] });
        console.log(resolveWorkspace({ session_id: 'next' }).project);
      `, cachePath + '.lock', workspace, code], { encoding: 'utf8' });
      expect(project.trim()).toBe('project');
    },
  );

  it('expires a cached mapping on reads without waiting for another write', async () => {
    const old = join(home, 'old'); const current = join(home, 'current');
    mkdirSync(old); mkdirSync(current);
    writeFileSync(cachePath, JSON.stringify({ session: { project: 'old', cwd: old, updatedAt: new Date(Date.now() - 8 * 86400000).toISOString() } }));
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    expect(resolveWorkspace({ session_id: 'session', workspace_roots: [current] }).project).toBe('current');
  });
  it('caps the cache after inserting the new session', async () => {
    const workspace = join(home, 'project'); mkdirSync(workspace);
    const entry = { project: 'project', cwd: workspace, updatedAt: new Date(Date.now() - 1000).toISOString() };
    writeFileSync(cachePath, JSON.stringify(Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['old-' + i, entry]))));
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    resolveWorkspace({ session_id: 'new', workspace_roots: [workspace] });
    const cache = JSON.parse(readFileSync(cachePath, 'utf8'));
    expect(Object.keys(cache)).toHaveLength(200); expect(cache.new.cwd).toBe(workspace);
  });
  it.each(['null', '[]', '{"session":null}'])('ignores malformed cache contents: %s', async raw => {
    const workspace = join(home, 'project'); mkdirSync(workspace); writeFileSync(cachePath, raw);
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    expect(resolveWorkspace({ session_id: 'session', workspace_roots: [workspace] }).project).toBe('project');
  });
  it('uses conversation_id for caching and toolArgs for workspace evidence', async () => {
    const workspace = join(home, 'project'); mkdirSync(workspace); writeFileSync(join(workspace, 'file.ts'), '');
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');
    expect(resolveWorkspace({ conversation_id: 'conversation', toolArgs: { path: join(workspace, 'file.ts') } }).project).toBe('project');
    expect(resolveWorkspace({ conversation_id: 'conversation' }).cwd).toBe(workspace);
  });
  it.each(['temporary', 'home'])('does not cache a generic ancestor of a missing %s tool path', async location => {
    const root = location === 'temporary' ? tmpdir() : home;
    const missing = join(root, `am-missing-${Date.now()}`, 'result.json');
    const workspace = join(home, 'actual-project');
    mkdirSync(workspace);
    const { resolveWorkspace } = await import('../src/hooks/cursor/workspace.js');

    expect(resolveWorkspace({ session_id: 'missing-tool', tool_input: { path: missing } }).project).toBe('unknown-project');
    expect(resolveWorkspace({ session_id: 'missing-tool', workspace_roots: [workspace] }).project).toBe('actual-project');

    vi.stubEnv('CURSOR_PROJECT_DIR', workspace);
    expect(resolveWorkspace({ session_id: 'tool-with-env', toolArgs: { path: missing } }).project).toBe('actual-project');
  });
  it('keeps shared project naming and explicit overrides across linked worktrees', async () => {
    const repo = join(home, 'main-repo'); const worktree = join(home, 'other-checkout'); mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture', '--allow-empty'], { cwd: repo });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: repo });
    const { enrichPayload } = await import('../src/hooks/cursor/delegate.js');
    const data = { session_id: 'worktree', workspace_roots: [worktree] };
    expect(enrichPayload(data).project).toBe('main-repo');
    vi.stubEnv('AGENTMEMORY_PROJECT_NAME', 'configured'); expect(enrichPayload(data).project).toBe('configured');
    expect(enrichPayload({ session_id: 'no-workspace' }).project).toBe('configured');
    vi.stubEnv('AGENTMEMORY_PROJECT_NAME', ''); expect(enrichPayload(data).project).toBe('main-repo');
  });
});
