#!/usr/bin/env node
import { createRequire } from "node:module";
import { execSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
//#region src/secret-store.ts
function unquote(value) {
	const quote = value[0];
	if ((quote === "\"" || quote === "'") && value.length > 1) {
		const close = value.indexOf(quote, 1);
		if (close !== -1) return value.slice(1, close);
	}
	const hash = value.indexOf(" #");
	return hash === -1 ? value : value.slice(0, hash).trim();
}
function readEnvFile(path = process.env["AGENTMEMORY_ENV_FILE"]) {
	try {
		const content = readFileSync(path || join(homedir(), ".agentmemory", ".env"), "utf-8");
		return typeof content === "string" ? content : "";
	} catch {
		return "";
	}
}
function readEnvFileValue(name, content = readEnvFile()) {
	let found = "";
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq).replace(/^export\s+/, "").trim() !== name) continue;
		found = unquote(trimmed.slice(eq + 1).trim());
	}
	return found;
}
//#endregion
//#region src/hooks/_project.ts
function resolveProject(cwd, gitEnv) {
	const explicit = process.env["AGENTMEMORY_PROJECT_NAME"];
	if (explicit && explicit.trim()) return explicit.trim();
	const dir = cwd && cwd.trim() ? cwd : process.cwd();
	const startDir = sessionStartDir();
	return repositoryName(dir, gitEnv) ?? (startDir && repositoryName(startDir, gitEnv)) ?? basename(startDir ?? dir);
}
function sessionStartDir() {
	return [process.env["DEVIN_PROJECT_DIR"], process.env["CLAUDE_PROJECT_DIR"]].find((dir) => dir?.trim());
}
function repositoryName(dir, env) {
	try {
		const [top, gitDir, commonDir] = execSync("git rev-parse --show-toplevel --git-dir --git-common-dir", {
			cwd: dir,
			env,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			timeout: 500
		}).toString().trim().split(/\r?\n/);
		if (top) return basename(repositoryRoot(dir, top, gitDir, commonDir));
	} catch {}
}
function repositoryRoot(dir, top, gitDir, commonDir) {
	if (!gitDir || !commonDir) return top;
	const physical = realpathSync(dir);
	const common = resolve(physical, commonDir);
	if (resolve(physical, gitDir) === common || basename(common) !== ".git") return top;
	return dirname(common);
}
function hookCwd(data) {
	if (!data || typeof data !== "object") return void 0;
	if (typeof data.cwd === "string" && data.cwd.trim()) return data.cwd;
	const roots = data.workspace_roots;
	if (Array.isArray(roots)) {
		for (const root of roots) if (typeof root === "string" && root.trim()) return root;
	}
	return sessionStartDir();
}
//#endregion
//#region src/hooks/_capture-paths.ts
const SEPARATORS = process.platform === "win32" ? /[\\/]+/ : /\/+/;
const LAST_COMPONENT = process.platform === "win32" ? /[^\\/]*$/ : /[^/]*$/;
const IGNORES_CASE = process.platform === "win32" || process.platform === "darwin";
function normalizePath(path) {
	const trimmed = (process.platform === "win32" ? path.replace(/\\/g, "/") : path).replace(/\/+$/, "");
	return IGNORES_CASE ? trimmed.toLowerCase() : trimmed;
}
function missingPath(error) {
	const code = error.code;
	return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}
function physicalPath(path, strict = false) {
	if (!isAbsolute(path)) return path;
	try {
		return realpathSync.native(path);
	} catch (error) {
		if (strict && !missingPath(error)) throw error;
		const parent = dirname(path);
		return parent === path ? path : join(physicalPath(parent, strict), basename(path));
	}
}
function expandHome(pattern) {
	return /^~(?=$|[\\/])/.test(pattern) ? homedir() + pattern.slice(1) : pattern;
}
const LITERAL_STAR = "\0";
const hideStars = (path) => path.replaceAll("*", LITERAL_STAR);
function patternForms(pattern, sessionDir) {
	const named = expandHome(pattern);
	const expanded = isAbsolute(named) || named.startsWith("**") ? named : resolve(hideStars(sessionDir), named);
	const star = expanded.indexOf("*");
	const fixed = star === -1 ? expanded : expanded.slice(0, star).replace(LAST_COMPONENT, "");
	if (!fixed) return [expanded];
	const rest = expanded.slice(fixed.length);
	const physical = hideStars(physicalPath(fixed.replaceAll(LITERAL_STAR, "*"), true));
	return [expanded, rest ? `${physical.replace(/[\\/]+$/, "")}/${rest}` : physical];
}
function folderRegExp(pattern) {
	const source = normalizePath(pattern).replace(/(\/\*\*)+$/, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/|\*+/g, (glob) => glob === "**/" ? "(?:.*/)?" : glob === "*" ? "[^/]*" : ".*").replaceAll(LITERAL_STAR, "\\*");
	return new RegExp(`^${source}(?:/.*)?$`, "s");
}
function matchesAlias(patterns, matches) {
	let directories = 128;
	let entries = 4096;
	for (const pattern of patterns) {
		const star = pattern.indexOf("*");
		if (star === -1 || !isAbsolute(pattern)) continue;
		const fixed = pattern.slice(0, star).replace(LAST_COMPONENT, "");
		const [component, ...rest] = pattern.slice(fixed.length).split(SEPARATORS);
		if (component.includes("**")) continue;
		const accepts = folderRegExp(component);
		const parent = fixed.replaceAll(LITERAL_STAR, "*");
		if (--directories < 0) return true;
		let dir;
		try {
			dir = opendirSync(parent);
			for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
				if (--entries < 0) return true;
				if (!entry.isSymbolicLink() && !entry.isDirectory()) continue;
				if (!accepts.test(normalizePath(entry.name))) continue;
				if (!rest.length && !entry.isSymbolicLink()) continue;
				const [, physical] = patternForms(join(hideStars(parent), hideStars(entry.name), ...rest), parent);
				if (matches(physical)) return true;
				if (physical.includes("*")) patterns.add(physical);
			}
		} catch (error) {
			if (!missingPath(error)) return true;
		} finally {
			dir?.closeSync();
		}
	}
	return false;
}
function isPathDenied(path, patterns) {
	const list = (patterns ?? "").split(",").map((part) => part.trim()).filter(Boolean);
	if (list.length === 0) return false;
	try {
		return matchesDeniedPath(path, list);
	} catch {
		return true;
	}
}
function matchesDeniedPath(path, list) {
	const folders = [...new Set([path, physicalPath(path, true)])];
	const forms = folders.map(normalizePath);
	const matches = (pattern) => {
		const re = folderRegExp(pattern);
		return forms.some((form) => re.test(form));
	};
	const aliases = /* @__PURE__ */ new Set();
	for (const pattern of list) for (const folder of folders) {
		const [named, physical] = patternForms(pattern, folder);
		if (matches(named) || physical && matches(physical)) return true;
		if (physical?.includes("*")) aliases.add(physical);
	}
	return matchesAlias(aliases, matches);
}
function isCaptureDeniedHere(data, fallback) {
	const name = "AGENTMEMORY_CAPTURE_DENY_PATHS";
	const patterns = process.env[name] ?? readEnvFileValue(name);
	if (!patterns?.trim()) return false;
	return isPathDenied(sessionStartDir() ?? hookCwd(data) ?? (fallback || process.cwd()), patterns);
}
//#endregion
//#region src/hooks/cursor/cursor-db.ts
/**
* Exact session -> workspace lookup from Cursor's own SQLite storage.
*
* Everything else in the resolver infers the workspace: from payload fields
* Cursor may or may not send, from paths that happen to appear in tool
* arguments, from a transcript directory name whose path separators have been
* flattened into hyphens. Those work, but they are inference, and inference
* that lands on the wrong project writes a user's memories into the wrong
* place without ever reporting an error.
*
* Cursor knows the answer exactly, and stores it. The layout (reverse
* engineered; see integrations/cursor/README.md for the full picture):
*
*   <userdir>/globalStorage/state.vscdb
*     ItemTable["composer.composerHeaders"]
*       -> { allComposers: [ { composerId, workspaceIdentifier: {
*              id, uri: { fsPath, ... } } } ] }
*
* A Cursor hook's `session_id` is the `composerId`, so one indexed lookup
* gives the workspace path with no guessing.
*
* Two things stop this from being the only strategy:
*
*  - Cursor 3.0 (April 2026) moved this index from per-workspace databases
*    into the global one, and the migration is lazy: a workspace migrates
*    when it is next opened. Machines still on <=2.6, or with workspaces not
*    opened since the upgrade, keep the old per-workspace `allComposers`
*    array instead. Both shapes are handled below.
*  - Reading SQLite needs a driver. `node:sqlite` only exists from Node 22.5,
*    and this package supports Node >=20. better-sqlite3 is an optional
*    dependency of the daemon, not something a hook can count on.
*
* So every failure path here returns null and the caller falls back to
* inference. This module is an accuracy upgrade, never a requirement.
*/
const require = createRequire(import.meta.url);
let driverCache;
let warningFilterInstalled = false;
function suppressSqliteExperimentalWarning() {
	if (warningFilterInstalled) return;
	warningFilterInstalled = true;
	const previous = process.listeners("warning");
	process.removeAllListeners("warning");
	process.on("warning", (warning) => {
		if (warning.name === "ExperimentalWarning" && /sqlite/i.test(warning.message)) return;
		for (const listener of previous) listener(warning);
	});
}
function requireQuietly(id) {
	suppressSqliteExperimentalWarning();
	try {
		return require(id);
	} catch {
		return null;
	}
}
function loadDriver() {
	if (driverCache !== void 0) return driverCache;
	const nodeSqlite = requireQuietly("node:sqlite");
	if (nodeSqlite?.DatabaseSync) {
		driverCache = { open: (path) => new nodeSqlite.DatabaseSync(path, { readOnly: true }) };
		return driverCache;
	}
	const better = requireQuietly("better-sqlite3");
	if (better) {
		driverCache = { open: (path) => new better(path, {
			readonly: true,
			fileMustExist: true
		}) };
		return driverCache;
	}
	driverCache = null;
	return driverCache;
}
/** Read one ItemTable value. Returns null for any failure, including a locked DB. */
function readItemTableValue(dbPath, key) {
	if (!existsSync(dbPath)) return null;
	const driver = loadDriver();
	if (!driver) return null;
	let db = null;
	try {
		db = driver.open(dbPath);
		const value = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key)?.value;
		if (typeof value === "string") return value;
		if (value instanceof Uint8Array) return Buffer.from(value).toString("utf-8");
		return null;
	} catch {
		return null;
	} finally {
		try {
			db?.close();
		} catch {}
	}
}
function cursorStorageCandidates() {
	const home = homedir();
	const bases = [];
	if (process.platform === "win32") {
		const appData = process.env["APPDATA"];
		if (appData) bases.push(join(appData, "Cursor", "User"));
		bases.push(join(home, "AppData", "Roaming", "Cursor", "User"));
	} else if (process.platform === "darwin") bases.push(join(home, "Library", "Application Support", "Cursor", "User"));
	else {
		const configHome = process.env["XDG_CONFIG_HOME"];
		if (configHome) bases.push(join(configHome, "Cursor", "User"));
		bases.push(join(home, ".config", "Cursor", "User"));
	}
	const withGlobal = [];
	const legacyOnly = [];
	for (const base of new Set(bases)) {
		const globalStorage = join(base, "globalStorage");
		const workspaceStorage = join(base, "workspaceStorage");
		if (existsSync(globalStorage)) withGlobal.push({
			globalStorage,
			workspaceStorage
		});
		else if (existsSync(workspaceStorage)) legacyOnly.push({
			globalStorage,
			workspaceStorage
		});
	}
	return [...withGlobal, ...legacyOnly];
}
function fsPathFromHeader(header) {
	const uri = header?.workspaceIdentifier?.uri;
	const value = uri?.fsPath ?? uri?.path;
	return typeof value === "string" && value.trim() ? value : null;
}
/** Cursor 3.0+: one central index in the global database. */
function fromGlobalIndex(sessionId, roots) {
	const raw = readItemTableValue(join(roots.globalStorage, "state.vscdb"), "composer.composerHeaders");
	if (!raw) return null;
	try {
		const hit = JSON.parse(raw).allComposers?.find((c) => c?.composerId === sessionId);
		return fsPathFromHeader(hit);
	} catch {
		return null;
	}
}
/** `{"folder":"file:///d%3A/repo"}`, or a vscode-remote:// URI we cannot map. */
function folderFromWorkspaceJson(workspaceDir) {
	const file = join(workspaceDir, "workspace.json");
	if (!existsSync(file)) return null;
	try {
		const folder = JSON.parse(readFileSync(file, "utf-8")).folder;
		if (typeof folder !== "string" || !folder.startsWith("file://")) return null;
		return fileURLToPath(folder);
	} catch {
		return null;
	}
}
const LEGACY_SCAN_LIMIT = 40;
function fromLegacyWorkspaceDbs(sessionId, roots) {
	if (!existsSync(roots.workspaceStorage)) return null;
	let dirs;
	try {
		dirs = readdirSync(roots.workspaceStorage).map((dir) => {
			try {
				return {
					dir,
					mtime: statSync(join(roots.workspaceStorage, dir, "state.vscdb")).mtimeMs
				};
			} catch {
				return null;
			}
		}).filter((x) => x !== null).sort((a, b) => b.mtime - a.mtime).slice(0, LEGACY_SCAN_LIMIT);
	} catch {
		return null;
	}
	for (const { dir } of dirs) {
		const raw = readItemTableValue(join(roots.workspaceStorage, dir, "state.vscdb"), "composer.composerData");
		if (!raw) continue;
		try {
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed.allComposers)) continue;
			if (!parsed.allComposers.some((c) => c?.composerId === sessionId)) continue;
			return folderFromWorkspaceJson(join(roots.workspaceStorage, dir));
		} catch {
			continue;
		}
	}
	return null;
}
/**
* The workspace directory Cursor recorded for this session, or null when it
* cannot be determined (no driver, no storage, workspace-less window, or a
* remote URI that does not map to a local path).
*/
function workspaceFromCursorDb(sessionId) {
	if (!sessionId) return null;
	for (const roots of cursorStorageCandidates()) {
		const workspace = fromGlobalIndex(sessionId, roots) ?? fromLegacyWorkspaceDbs(sessionId, roots);
		if (workspace !== null) return workspace;
	}
	return null;
}
//#endregion
//#region src/hooks/cursor/workspace.ts
const HOME = homedir();
const CURSOR_PROJECTS_DIR = join(HOME, ".cursor", "projects");
const SESSION_CACHE_PATH = join(HOME, ".cursor", "hooks", ".agentmemory-session-cache.json");
const HOOK_PAYLOAD_DIR = join(HOME, ".cursor", "hooks", ".am-hook-payloads");
const SESSION_CACHE_MAX_AGE_MS = 10080 * 60 * 1e3;
const SESSION_CACHE_MAX_ENTRIES = 200;
const SESSION_CACHE_LOCK_MAX_AGE_MS = 3e4;
function normalizePathSlashes(value) {
	return String(value).replace(/\\/g, "/");
}
function isCursorMetadataPath(value) {
	if (!value || typeof value !== "string") return false;
	const trimmed = normalizePathSlashes(value.trim());
	if (trimmed === ".cursor") return true;
	if (/(^|\/)\.cursor\/worktrees\/[^/]/.test(trimmed)) return false;
	return /(^|\/)\.cursor(\/|$)/.test(trimmed);
}
function pathUnderHome(value) {
	if (typeof value !== "string") return false;
	const homeNorm = normalizePathSlashes(HOME);
	const valueNorm = normalizePathSlashes(value);
	return valueNorm === homeNorm || valueNorm.startsWith(`${homeNorm}/`);
}
function isIdeInstallPath(value) {
	if (!value || typeof value !== "string") return false;
	const norm = normalizePathSlashes(value).toLowerCase();
	return /(^|[\\/])(programs|program files|program files \(x86\))[\\/]cursor([\\/]|$)/i.test(norm) || /cursor\.app[\\/]contents/i.test(norm) || /(^|[\\/])microsoft vs code[\\/]resources[\\/]app([\\/]|$)/i.test(norm);
}
function isBadPath(value) {
	if (!value || typeof value !== "string") return true;
	const trimmed = normalizePathSlashes(value.trim());
	if (!trimmed || trimmed === "/" || trimmed === ".") return true;
	if (/^[a-zA-Z]:\/?$/.test(trimmed)) return true;
	if (isCursorMetadataPath(trimmed)) return true;
	if (isIdeInstallPath(trimmed)) return true;
	return false;
}
function sleepMs(ms) {
	const end = Date.now() + ms;
	while (Date.now() < end);
}
function removeSessionCacheLock(path, owner) {
	if (owner) try {
		unlinkSync(join(path, owner));
	} catch {}
	try {
		rmdirSync(path);
	} catch {}
}
function recoverSessionCacheLock(path) {
	try {
		const lock = lstatSync(path);
		if (lock.isFile() && lock.size === 0 && Date.now() - lock.mtimeMs > SESSION_CACHE_LOCK_MAX_AGE_MS) unlinkSync(path);
		else if (lock.isDirectory()) {
			const owners = readdirSync(path);
			if (owners.length === 0) removeSessionCacheLock(path);
			else if (owners.length === 1) {
				const owner = owners[0];
				const match = /^([1-9]\d*)-(\d+)-[a-zA-Z0-9]+$/.exec(owner);
				if (!match) return;
				const pid = Number(match[1]);
				if (!Number.isSafeInteger(pid) || pid > 2147483647) return;
				if (Date.now() - Number(match[2]) > SESSION_CACHE_LOCK_MAX_AGE_MS) {
					removeSessionCacheLock(path, owner);
					return;
				}
				try {
					process.kill(pid, 0);
				} catch (error) {
					if (error.code === "ESRCH") removeSessionCacheLock(path, owner);
				}
			}
		}
	} catch {}
}
function isSessionCacheLockConflict(error) {
	const code = error.code;
	if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") return true;
	return process.platform === "win32" && (code === "EPERM" || code === "EACCES");
}
function withSessionCacheLock(fn) {
	const lockPath = `${SESSION_CACHE_PATH}.lock`;
	mkdirSync(dirname(SESSION_CACHE_PATH), { recursive: true });
	let staging;
	try {
		staging = mkdtempSync(`${lockPath}.`);
	} catch {
		return;
	}
	const owner = `${process.pid}-${Date.now()}-${staging.slice(lockPath.length + 1)}`;
	try {
		try {
			writeFileSync(join(staging, owner), "");
		} catch {
			return;
		}
		for (let i = 0; i < 50; i++) {
			try {
				renameSync(staging, lockPath);
			} catch (error) {
				if (!isSessionCacheLockConflict(error)) return void 0;
				recoverSessionCacheLock(lockPath);
				sleepMs(10);
				continue;
			}
			try {
				return fn(join(lockPath, owner));
			} finally {
				removeSessionCacheLock(lockPath, owner);
			}
		}
	} finally {
		removeSessionCacheLock(staging, owner);
	}
}
function loadSessionCache() {
	try {
		const value = JSON.parse(readFileSync(SESSION_CACHE_PATH, "utf-8"));
		return value && typeof value === "object" && !Array.isArray(value) ? value : {};
	} catch {
		return {};
	}
}
function pruneSessionCache(cache, now) {
	const fresh = Object.entries(cache).filter(([, entry]) => {
		const updated = Date.parse(entry?.updatedAt ?? "");
		return typeof entry?.project === "string" && typeof entry?.cwd === "string" && Number.isFinite(updated) && now - updated < SESSION_CACHE_MAX_AGE_MS;
	});
	fresh.sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt));
	return Object.fromEntries(fresh.slice(0, SESSION_CACHE_MAX_ENTRIES));
}
function rememberSession(sessionId, project, cwd) {
	if (!sessionId || !project || project === ".cursor") return;
	withSessionCacheLock((ownerPath) => {
		try {
			const now = Date.now();
			const previous = loadSessionCache();
			delete previous[sessionId];
			const cache = pruneSessionCache({
				[sessionId]: {
					project,
					cwd,
					updatedAt: new Date(now).toISOString()
				},
				...previous
			}, now);
			const tmp = `${SESSION_CACHE_PATH}.${process.pid}.${Date.now()}.tmp`;
			writeFileSync(tmp, JSON.stringify(cache, null, 2));
			if (existsSync(ownerPath)) renameSync(tmp, SESSION_CACHE_PATH);
			else unlinkSync(tmp);
		} catch {}
	});
}
function recallSession(sessionId) {
	if (!sessionId) return null;
	const cache = pruneSessionCache(loadSessionCache(), Date.now());
	return Object.hasOwn(cache, sessionId) ? cache[sessionId] : null;
}
const SYSTEM_PATH_PREFIXES = [
	"/usr/",
	"/etc/",
	"/bin/",
	"/sbin/",
	"/lib/",
	"/lib64/",
	"/opt/",
	"/var/",
	"/proc/",
	"/sys/",
	"/dev/",
	"/run/",
	"/boot/",
	"/snap/",
	"/nix/"
];
function normalizedPathForms(value) {
	const lexical = posix.normalize(normalizePathSlashes(value));
	try {
		const physical = posix.normalize(normalizePathSlashes(realpathSync.native(value)));
		if (lexical !== physical) return [lexical, physical];
	} catch {}
	return [lexical];
}
function isSystemPath(value) {
	if (/^(?:\/\/|\\\\)/.test(value)) return false;
	const systemPaths = normalizedPathForms(value).filter((path) => SYSTEM_PATH_PREFIXES.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix)));
	if (!systemPaths.length) return false;
	const tempPrefixes = normalizedPathForms(tmpdir()).map((path) => `${path.replace(/\/$/, "")}/`);
	return systemPaths.some((path) => !tempPrefixes.some((prefix) => path.startsWith(prefix)));
}
function isCollectablePath(value) {
	if (typeof value !== "string" || isCursorMetadataPath(value)) return false;
	if (pathUnderHome(value)) return true;
	if (/^[a-zA-Z]:[\\/]/.test(value)) return true;
	if (value.startsWith("/")) return !isSystemPath(value);
	return false;
}
function collectPathStrings(value, out = []) {
	if (typeof value === "string") {
		if (isCollectablePath(value)) out.push(value);
		return out;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectPathStrings(item, out);
		return out;
	}
	if (value && typeof value === "object") for (const v of Object.values(value)) collectPathStrings(v, out);
	return out;
}
function pathExists(pathValue) {
	if (existsSync(pathValue)) return true;
	if (process.platform === "win32") {
		const native = pathValue.replace(/\//g, "\\");
		if (native !== pathValue && existsSync(native)) return true;
	}
	return false;
}
const MAX_ANCESTOR_STEPS = 64;
function existingAncestor(pathValue) {
	let current = pathValue;
	for (let step = 0; step < MAX_ANCESTOR_STEPS; step++) {
		if (!current || current === HOME || current === "/") return null;
		if (pathExists(current)) {
			const resolved = process.platform === "win32" ? current.replace(/\//g, "\\") : current;
			try {
				if (statSync(resolved).isFile()) return dirname(resolved);
			} catch {}
			return resolved;
		}
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
	return null;
}
function gitRootFromPath(targetPath) {
	return execSync("git rev-parse --show-toplevel", {
		cwd: targetPath,
		encoding: "utf-8",
		stdio: [
			"ignore",
			"pipe",
			"ignore"
		],
		timeout: 500
	}).trim();
}
function gitRootNearby(startPath) {
	let current = startPath;
	for (let step = 0; step < MAX_ANCESTOR_STEPS; step++) {
		if (!current || current === "/") return null;
		if (pathExists(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
	return null;
}
function projectFromPath(targetPath) {
	try {
		return {
			name: resolveProject(gitRootFromPath(targetPath)),
			fromGitRoot: true
		};
	} catch {
		if (isSystemPath(targetPath)) return null;
		return {
			name: resolveProject(targetPath),
			fromGitRoot: false
		};
	}
}
function decodeSlugCandidates(slug) {
	if (!slug || slug === "empty-window") return [];
	if (/^\d{10,}$/.test(slug)) return [];
	const parts = slug.split("-");
	if (!parts.length) return [];
	const results = /* @__PURE__ */ new Set();
	function walk(index, currentPath) {
		if (index >= parts.length) {
			results.add(currentPath);
			return;
		}
		for (let take = 1; index + take <= parts.length; take++) {
			const next = `${currentPath}/${parts.slice(index, index + take).join("-")}`;
			if (!pathExists(next)) continue;
			walk(index + take, next);
		}
	}
	const first = parts[0];
	if (first && /^[a-zA-Z]$/.test(first)) walk(1, `${first.toUpperCase()}:`);
	walk(0, "");
	return [...results];
}
function pickBestCandidate(candidates, preferredLabel) {
	if (!candidates.length) return null;
	if (preferredLabel) {
		const labelMatch = candidates.find((p) => basename(p) === preferredLabel);
		if (labelMatch) return labelMatch;
	}
	const gitRoots = [];
	for (const candidate of candidates) try {
		gitRoots.push(gitRootFromPath(candidate));
	} catch {}
	const uniqueGitRoots = [...new Set(gitRoots)];
	if (uniqueGitRoots.length === 1) return uniqueGitRoots[0] ?? null;
	return candidates.sort((a, b) => b.length - a.length)[0] ?? null;
}
function findSessionTranscript(sessionId) {
	if (!sessionId || !existsSync(CURSOR_PROJECTS_DIR)) return null;
	for (const slug of readdirSync(CURSOR_PROJECTS_DIR)) {
		const transcriptsRoot = join(CURSOR_PROJECTS_DIR, slug, "agent-transcripts");
		if (!existsSync(transcriptsRoot)) continue;
		for (const entry of readdirSync(transcriptsRoot)) if (entry === sessionId || entry.startsWith(`${sessionId}-`)) {
			const transcriptFile = join(transcriptsRoot, entry, `${entry}.jsonl`);
			return {
				slug,
				transcriptFile: existsSync(transcriptFile) ? transcriptFile : null
			};
		}
	}
	return null;
}
const TRANSCRIPT_SCAN_BYTES = 25e4;
const TRANSCRIPT_CANDIDATE_LIMIT = 120;
const TRANSCRIPT_MATCH_LIMIT = 4e3;
const TRANSCRIPT_MIN_VOTES = 3;
const TRANSCRIPT_PATH_PATTERNS = [/[a-zA-Z]:[A-Za-z0-9._@+\-/]{3,240}/g, /\/[A-Za-z0-9._@+\-/]{3,240}/g];
function workspaceFromTranscriptFile(transcriptFile) {
	if (!transcriptFile || !existsSync(transcriptFile)) return null;
	let chunk;
	const fd = openSync(transcriptFile, "r");
	try {
		const buffer = Buffer.alloc(TRANSCRIPT_SCAN_BYTES);
		const bytes = readSync(fd, buffer, 0, buffer.length, 0);
		chunk = normalizePathSlashes(buffer.subarray(0, bytes).toString("utf8"));
	} finally {
		closeSync(fd);
	}
	const counts = /* @__PURE__ */ new Map();
	const seen = /* @__PURE__ */ new Set();
	for (const pattern of TRANSCRIPT_PATH_PATTERNS) {
		pattern.lastIndex = 0;
		let match;
		let scanned = 0;
		while ((match = pattern.exec(chunk)) !== null) {
			if (++scanned > TRANSCRIPT_MATCH_LIMIT) break;
			if (seen.size >= TRANSCRIPT_CANDIDATE_LIMIT) break;
			const value = match[0];
			if (seen.has(value)) continue;
			seen.add(value);
			if (value.startsWith("//")) continue;
			if (isCursorMetadataPath(value) || isIdeInstallPath(value) || isSystemPath(value)) continue;
			const existing = existingDirectory(value);
			if (!existing || existing === HOME || isBadPath(existing)) continue;
			const root = gitRootNearby(existing);
			if (!root || root === HOME || isBadPath(root)) continue;
			counts.set(root, (counts.get(root) || 0) + 1);
		}
	}
	let best = null;
	let bestCount = 0;
	for (const [pathValue, count] of counts) if (count > bestCount) {
		best = pathValue;
		bestCount = count;
	}
	return bestCount >= TRANSCRIPT_MIN_VOTES ? best : null;
}
function workspaceFromSessionId(sessionId) {
	const hit = findSessionTranscript(sessionId);
	if (!hit) return null;
	const preferredLabel = process.env["CURSOR_WORKSPACE_LABEL"] || "";
	const fromSlug = pickBestCandidate(decodeSlugCandidates(hit.slug), preferredLabel);
	if (fromSlug) return fromSlug;
	return workspaceFromTranscriptFile(hit.transcriptFile);
}
function readHookStdinComplete(maxWaitMs = 3e4) {
	return new Promise((resolve) => {
		let input = "";
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			try {
				process.stdin.destroy();
			} catch {}
			resolve(input);
		};
		const t = setTimeout(finish, maxWaitMs);
		if (t.unref) t.unref();
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (c) => {
			input += c;
		});
		process.stdin.on("end", () => {
			clearTimeout(t);
			finish();
		});
		process.stdin.on("error", () => {
			clearTimeout(t);
			finish();
		});
	});
}
function writeHookPayloadTemp(input) {
	mkdirSync(HOOK_PAYLOAD_DIR, { recursive: true });
	try {
		chmodSync(HOOK_PAYLOAD_DIR, 448);
	} catch {}
	const path = join(HOOK_PAYLOAD_DIR, `am-hook-${process.pid}-${Date.now()}.json`);
	writeFileSync(path, input, {
		encoding: "utf-8",
		mode: 384
	});
	return path;
}
function readWorkerHookPayload() {
	const file = process.env["AM_HOOK_INPUT_FILE"];
	if (!file) {
		console.error("[agentmemory] missing AM_HOOK_INPUT_FILE in worker");
		return null;
	}
	try {
		const raw = readFileSync(file, "utf-8");
		const value = JSON.parse(raw);
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch (err) {
		console.error("[agentmemory] failed to parse hook payload:", err.message);
		return null;
	} finally {
		try {
			unlinkSync(file);
		} catch {}
	}
}
function isMetadataProject(project) {
	return project.name.startsWith(".") && !project.fromGitRoot;
}
function isHomeDirectory(pathValue) {
	return normalizePathSlashes(pathValue) === normalizePathSlashes(HOME);
}
function existingDirectory(pathValue) {
	if (!pathExists(pathValue)) return null;
	const resolved = process.platform === "win32" ? pathValue.replace(/\//g, "\\") : pathValue;
	try {
		return statSync(resolved).isFile() ? dirname(resolved) : resolved;
	} catch {
		return null;
	}
}
function resolveFromPathCandidates(candidates, sessionId, options = {}) {
	for (const candidate of candidates) {
		if (typeof candidate !== "string" || isBadPath(candidate)) continue;
		const existing = options.exact ? existingDirectory(candidate) : existingAncestor(candidate);
		if (!existing || isBadPath(existing)) continue;
		const project = projectFromPath(existing);
		if (!project) continue;
		if (isHomeDirectory(existing) && !project.fromGitRoot) continue;
		if (!isMetadataProject(project)) {
			if (options.remember !== false) rememberSession(sessionId, project.name, existing);
			return {
				project: project.name,
				cwd: existing
			};
		}
	}
	return null;
}
function debugLayer(layer, result) {
	if (result && process.env["AM_CURSOR_DEBUG"] === "1") console.error(`[agentmemory] workspace resolved by ${layer}: ${result.project} (${result.cwd})`);
	return result;
}
function reportedWorkspacePaths(data) {
	return [
		...Array.isArray(data?.["workspace_roots"]) ? data["workspace_roots"] : [],
		...Array.isArray(data?.["workspace_folders"]) ? data["workspace_folders"] : [],
		data?.["workspace_folder"],
		data?.["workspaceFolder"],
		data?.["workspace"],
		data?.["cwd"],
		data?.["root_path"],
		data?.["project_path"]
	];
}
function resolveWorkspace(data) {
	const sessionId = [
		data?.["session_id"],
		data?.["sessionId"],
		data?.["conversation_id"]
	].find((value) => typeof value === "string" && Boolean(value.trim()));
	const cached = recallSession(sessionId);
	if (cached?.cwd && !isBadPath(cached.cwd) && existingDirectory(cached.cwd)) {
		const project = isSystemPath(cached.cwd) ? projectFromPath(cached.cwd)?.name : resolveProject(cached.cwd);
		if (project !== void 0) return {
			project,
			cwd: cached.cwd
		};
	}
	const fromPayload = debugLayer("payload", resolveFromPathCandidates(reportedWorkspacePaths(data), sessionId));
	if (fromPayload) return fromPayload;
	const fromTools = debugLayer("tool_input", resolveFromPathCandidates(collectPathStrings(data?.["tool_input"] ?? data?.["toolArgs"]).map(existingDirectory).filter((p) => Boolean(p) && !isIdeInstallPath(p)), sessionId));
	if (fromTools) return fromTools;
	if (sessionId) {
		const fromDb = debugLayer("cursor-db", resolveFromPathCandidates([workspaceFromCursorDb(sessionId)], sessionId, { exact: true }));
		if (fromDb) return fromDb;
		const fromSession = debugLayer("transcript-dir", resolveFromPathCandidates([workspaceFromSessionId(sessionId)], sessionId, { exact: true }));
		if (fromSession) return fromSession;
	}
	const fromEnv = debugLayer("env", resolveFromPathCandidates([
		process.env["CURSOR_PROJECT_DIR"],
		process.env["CURSOR_WORKSPACE_ROOT"],
		process.env["CURSOR_WORKSPACE_FOLDER"]
	], sessionId));
	if (fromEnv) return fromEnv;
	const fromLaunch = debugLayer("launch-env", resolveFromPathCandidates([process.env["PWD"], process.env["VSCODE_CWD"]], sessionId, { remember: false }));
	if (fromLaunch) return fromLaunch;
	const label = process.env["CURSOR_WORKSPACE_LABEL"];
	if (label) return {
		project: label,
		cwd: label
	};
	return {
		project: "unknown-project",
		cwd: "unknown-project"
	};
}
//#endregion
//#region src/hooks/cursor/delegate.ts
const HOOK_MAP = {
	sessionStart: "session-start.mjs",
	beforeSubmitPrompt: "prompt-submit.mjs",
	preToolUse: "pre-tool-use.mjs",
	postToolUse: "post-tool-use.mjs",
	postToolUseFailure: "post-tool-failure.mjs",
	preCompact: "pre-compact.mjs",
	subagentStart: "subagent-start.mjs",
	subagentStop: "subagent-stop.mjs",
	stop: "stop.mjs",
	sessionEnd: "session-end.mjs"
};
function isCursorHookKey(value) {
	return typeof value === "string" && Object.hasOwn(HOOK_MAP, value);
}
const SLOW_HOOKS = new Set(["stop", "sessionEnd"]);
function defaultOfficialDir() {
	return join(dirname(fileURLToPath(import.meta.url)), "..");
}
function enrichPayload(data) {
	const { project: resolvedProject, cwd } = resolveWorkspace(data);
	const project = process.env["AGENTMEMORY_PROJECT_NAME"]?.trim() || resolvedProject;
	return {
		project,
		payload: {
			...data,
			session_id: data["session_id"] ?? data["sessionId"] ?? data["conversation_id"],
			cwd,
			project
		}
	};
}
function isReportedFolderDenied(data, resolvedCwd) {
	const paths = reportedWorkspacePaths(data).filter((path) => typeof path === "string" && isAbsolute(path));
	if (typeof resolvedCwd !== "string" || !isAbsolute(resolvedCwd)) return paths.length ? paths.some((cwd) => isCaptureDeniedHere({ cwd })) : isCaptureDeniedHere(data);
	return paths.some((reported) => {
		if (reported === resolvedCwd || existsSync(reported)) return false;
		const inside = relative(physicalPath(resolvedCwd), physicalPath(reported));
		return !isAbsolute(inside) && !/^\.\.(?:[\\/]|$)/.test(inside) && isCaptureDeniedHere({ cwd: reported });
	});
}
function delegateHook(hookKey, data, options = {}) {
	const script = HOOK_MAP[hookKey];
	const scriptPath = join(options.officialDir ?? defaultOfficialDir(), script);
	if (!existsSync(scriptPath)) {
		console.error(`[agentmemory] cursor hook "${hookKey}": canonical hook not found at ${scriptPath}. Run \`npm run build\` in the agentmemory checkout.`);
		return 0;
	}
	const { project, payload } = enrichPayload(data);
	if (isReportedFolderDenied(data, payload.cwd)) return 0;
	if (hookKey === "subagentStop") {
		payload.agent_type ||= data.agentType || data.agentDisplayName || data.agentName || data.subagent_type;
		payload.last_assistant_message ??= data.response ?? data.summary;
	}
	const child = spawnSync(process.execPath, [scriptPath], {
		input: JSON.stringify(payload),
		env: {
			...process.env,
			AGENTMEMORY_PROJECT_NAME: project
		},
		encoding: "utf-8",
		maxBuffer: 10 * 1024 * 1024,
		timeout: SLOW_HOOKS.has(hookKey) ? 18e4 : 3e4
	});
	if (child.stdout) process.stdout.write(child.stdout);
	if (child.stderr) process.stderr.write(child.stderr);
	if (child.error) {
		console.error(`[agentmemory] cursor hook "${hookKey}" could not run ${script}: ${child.error.message}`);
		return 0;
	}
	if (child.signal) {
		console.error(`[agentmemory] cursor hook "${hookKey}" (${script}) was killed by ${child.signal} -- treating as no-op`);
		return 0;
	}
	return child.status ?? 0;
}
//#endregion
//#region src/hooks/cursor/run-detached.ts
const IS_WORKER = process.env["AM_HOOK_WORKER"] === "1";
const hookKey = process.argv[2];
function runWorker() {
	const watchdog = setTimeout(() => process.exit(0), hookKey === "sessionEnd" ? 25e4 : 13e4);
	try {
		const data = readWorkerHookPayload();
		if (!data || !isCursorHookKey(hookKey)) return;
		delegateHook(hookKey, data);
	} finally {
		clearTimeout(watchdog);
		process.exit(0);
	}
}
async function runParent() {
	if (!isCursorHookKey(hookKey)) process.exit(0);
	const payloadFile = writeHookPayloadTemp(await readHookStdinComplete());
	const child = spawn(process.execPath, [fileURLToPath(import.meta.url), hookKey], {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
		env: {
			...process.env,
			AM_HOOK_WORKER: "1",
			AM_HOOK_INPUT_FILE: payloadFile
		}
	});
	child.unref();
	const bail = setTimeout(() => process.exit(0), 2e3);
	if (bail.unref) bail.unref();
	child.on("spawn", () => process.exit(0));
	child.on("error", (err) => {
		console.error("[agentmemory] failed to spawn detached hook worker:", err.message);
		try {
			unlinkSync(payloadFile);
		} catch {}
		process.exit(0);
	});
}
if (IS_WORKER) runWorker();
else runParent().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=run-detached.mjs.map