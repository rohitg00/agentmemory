#!/usr/bin/env node
import { text } from "node:stream/consumers";
import { existsSync, opendirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execSync } from "node:child_process";
//#region src/hooks/_input.ts
async function readHookInput(stream = process.stdin) {
	const input = await text(stream);
	try {
		const data = JSON.parse(input);
		if (!data || typeof data !== "object" || Array.isArray(data)) return null;
		return {
			input,
			data
		};
	} catch {
		return null;
	}
}
//#endregion
//#region src/cli-data-dir.ts
function argValue(args, name) {
	const equals = `${name}=`;
	const inline = args.find((arg) => arg.startsWith(equals));
	if (inline) return inline.slice(equals.length);
	const idx = args.indexOf(name);
	if (idx !== -1) return args[idx + 1];
}
function expandHome$1(pathValue, home) {
	if (pathValue === "~") return home;
	if (pathValue.startsWith("~/") || pathValue.startsWith("~\\")) return join(home, pathValue.slice(2));
	return pathValue;
}
function isFullyQualifiedWindowsPath(pathValue) {
	return /^[A-Za-z]:[\\/]/.test(pathValue) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(pathValue);
}
function absoluteDataDir(pathValue, cwd, home) {
	const expanded = expandHome$1(pathValue, home);
	if (platform() === "win32") return resolve(cwd, expanded);
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}
function platformDefaultDataDir(env, home, nodePlatform, useXdg = true) {
	if (nodePlatform === "darwin") return join(home, "Library", "Application Support", "agentmemory");
	if (nodePlatform === "win32") {
		const appData = env["APPDATA"];
		return appData && isFullyQualifiedWindowsPath(appData) ? join(appData, "agentmemory") : join(home, ".agentmemory");
	}
	const xdgDataHome = env["XDG_DATA_HOME"];
	if (useXdg && xdgDataHome && isAbsolute(xdgDataHome)) return join(xdgDataHome, "agentmemory");
	return join(home, ".local", "share", "agentmemory");
}
function nearestGitParent(pathValue) {
	let current = pathValue;
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return void 0;
		current = parent;
	}
}
function isWithin(parent, child) {
	const pathFromParent = relative(parent, child);
	return pathFromParent === "" || pathFromParent !== ".." && !pathFromParent.startsWith(`..${sep}`) && !isAbsolute(pathFromParent);
}
const POPULATED_SCOPE_FILES = ["mem%3Asessions.bin", "mem%3Amemories.bin"];
function hasLegacyStore(dir) {
	return existsSync(join(dir, "state_store.db")) || existsSync(join(dir, "iii-config.yaml"));
}
function hasPopulatedStore(dir) {
	return POPULATED_SCOPE_FILES.some((name) => {
		try {
			return statSync(join(dir, "state_store.db", name)).size > 0;
		} catch {
			return false;
		}
	});
}
function resolveDataDir(options = {}) {
	const args = options.args ?? process.argv.slice(2);
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const home = options.home ?? homedir();
	const nodePlatform = options.platform ?? platform();
	const parsedInstance = parseInt(argValue(args, "--instance") ?? "0", 10);
	const instance = parsedInstance > 0 && parsedInstance <= 50 ? parsedInstance : 0;
	const forInstance = (dataDir) => instance ? join(dataDir, `instance-${instance}`) : dataDir;
	const flagValue = argValue(args, "--data-dir");
	if (flagValue) return {
		dataDir: forInstance(absoluteDataDir(flagValue, cwd, home)),
		source: "flag"
	};
	const envValue = env["AGENTMEMORY_DATA_DIR"];
	if (envValue) return {
		dataDir: forInstance(absoluteDataDir(envValue, cwd, home)),
		source: "env"
	};
	const defaultDir = platformDefaultDataDir(env, home, nodePlatform);
	let defaultResolution = {
		dataDir: forInstance(defaultDir),
		source: "default"
	};
	const gitParent = nearestGitParent(cwd);
	if (gitParent && isWithin(gitParent, defaultDir)) {
		const relocated = platformDefaultDataDir(env, home, nodePlatform, false);
		if (relocated !== defaultDir) defaultResolution = {
			dataDir: forInstance(relocated),
			source: "default",
			relocatedFrom: defaultDir
		};
	}
	const legacyDir = resolve(cwd, "data");
	if (options.adoptLegacy === false || instance !== 0 || !hasLegacyStore(legacyDir)) return defaultResolution;
	if (hasPopulatedStore(defaultResolution.dataDir)) return {
		...defaultResolution,
		ignoredLegacy: legacyDir
	};
	return {
		dataDir: legacyDir,
		source: "legacy"
	};
}
//#endregion
//#region src/secret-store.ts
const SECRET_KEY = "AGENTMEMORY_SECRET";
function agentmemoryHomeDir() {
	return process.env["AGENTMEMORY_DATA_DIR"] || join(homedir(), ".agentmemory");
}
function secretFilePath() {
	return join(agentmemoryHomeDir(), "secret");
}
function usable(value) {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("${") && trimmed.endsWith("}")) return "";
	return trimmed;
}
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
function readClientFileSettings(path) {
	const content = readEnvFile(path);
	return {
		url: usable(readEnvFileValue("AGENTMEMORY_URL", content)),
		secret: usable(readEnvFileValue(SECRET_KEY, content))
	};
}
function readEnvFileSecret() {
	return usable(readEnvFileValue(SECRET_KEY));
}
function readSecretFile(path) {
	try {
		return usable(readFileSync(path, "utf-8"));
	} catch {
		return "";
	}
}
function legacyDataDirSecretPaths(env = process.env) {
	const dataDir = env["AGENTMEMORY_DATA_DIR"];
	if (!dataDir) return [];
	const paths = [
		join(dataDir, "secret"),
		join(dataDir, ".hmac"),
		join(dataDir, "..", ".hmac")
	];
	return [...new Set(paths.filter((path) => path !== secretFilePath()))];
}
function readStoredSecret(env = process.env) {
	const canonicalPath = canonicalSecretPath();
	const localPath = secretFilePath();
	const legacyPaths = legacyDataDirSecretPaths(env);
	return readSecretFile(canonicalPath) || (localPath === canonicalPath ? "" : readSecretFile(localPath)) || legacyPaths.map(readSecretFile).find(Boolean) || "";
}
function isLoopbackUrl(url) {
	let hostname;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	const bare = hostname.replace(/^\[|\]$/g, "");
	return bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/.test(bare);
}
function secretTransportAllowed(url) {
	try {
		const parsed = new URL(url);
		return !parsed.username && !parsed.password && (parsed.protocol === "https:" || parsed.protocol === "http:" && isLoopbackUrl(url));
	} catch {
		return false;
	}
}
var InsecureSecretTransportError = class extends Error {
	constructor(url) {
		let target = "AGENTMEMORY_URL";
		try {
			target = new URL(url).origin;
		} catch {}
		super(`Refusing to send memory data or credentials over plain HTTP to ${target}. Use an https:// AGENTMEMORY_URL, or reach the server through a loopback address (for example an SSH tunnel to http://localhost:3111).`);
		this.name = "InsecureSecretTransportError";
	}
};
function localEndpoint(url) {
	if (!url || !isLoopbackUrl(url)) return "";
	return new URL(url).href.replace(/\/+$/, "");
}
function resolveClientSecret(baseUrl, env = process.env, file) {
	if (!secretTransportAllowed(baseUrl)) throw new InsecureSecretTransportError(baseUrl);
	const fromEnv = usable(env[SECRET_KEY]);
	if (fromEnv) return fromEnv;
	if (env.AGENTMEMORY_CREDENTIAL_MODE === "explicit") return "";
	if (!isLoopbackUrl(baseUrl)) return "";
	if (file) return (!file.url || localEndpoint(file.url) === localEndpoint(baseUrl)) && file.secret || readStoredSecret(env);
	return readEnvFileSecret() || readStoredSecret(env);
}
function canonicalSecretPath() {
	return join(homedir(), ".agentmemory", "secret");
}
function managedDaemonSecret(url) {
	const restPort = Number(/^http:\/\/127\.0\.0\.1:(\d+)\/*$/i.exec(url)?.[1]);
	if (!restPort || restPort > 65535) return "";
	const dirs = [join(homedir(), ".agentmemory")];
	const instance = (restPort - 3111) / 100;
	if (Number.isInteger(instance) && instance >= 1 && instance <= 50) {
		const { APPDATA, XDG_DATA_HOME } = process.env;
		dirs.push(resolveDataDir({
			args: ["--instance", String(instance)],
			env: {
				APPDATA,
				XDG_DATA_HOME
			}
		}).dataDir);
	}
	for (const dir of dirs) try {
		const state = JSON.parse(readFileSync(join(dir, "engine-state.json"), "utf8"));
		const { composePid } = state;
		if (state.kind !== "compose" || state.restPort !== restPort || state.namespace !== `agentmemory-${restPort}` || !Number.isSafeInteger(composePid) || composePid <= 0) continue;
		process.kill(composePid, 0);
		return readSecretFile(canonicalSecretPath());
	} catch {}
	return "";
}
//#endregion
//#region src/utils/utf16.ts
const HAS_LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function hasLoneSurrogate(text) {
	return HAS_LONE_SURROGATE_RE.test(text);
}
function toWellFormedUtf16(text) {
	if (!hasLoneSurrogate(text)) return text;
	return text.replace(LONE_SURROGATE_RE, "�");
}
const AGENT_ID_LIMIT = 128;
function agentIdFilter(raw) {
	if (typeof raw !== "string") return void 0;
	const id = raw.length === AGENT_ID_LIMIT && raw === raw.trimStart() ? raw : raw.trim();
	return id ? toWellFormedUtf16(id) : void 0;
}
function normalizeAgentId(raw) {
	const id = agentIdFilter(raw);
	if (!id || id.length <= AGENT_ID_LIMIT) return id;
	const bounded = sliceUtf16Safe(id, AGENT_ID_LIMIT);
	return bounded.length === AGENT_ID_LIMIT ? bounded : bounded.trimEnd() || void 0;
}
function captureAgentId(raw) {
	return normalizeAgentId(raw)?.trimEnd() || void 0;
}
function sliceUtf16Safe(text, maxUnits) {
	if (maxUnits <= 0) return "";
	if (text.length <= maxUnits) return text;
	const end = /[\uD800-\uDBFF]/.test(text[maxUnits - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[maxUnits] ?? "") ? maxUnits - 1 : maxUnits;
	return text.slice(0, end);
}
//#endregion
//#region src/hooks/_endpoint.ts
const OPTION_PREFIX = "CLAUDE_PLUGIN_OPTION_";
const DEFAULT_URL = "http://localhost:3111";
function filled(value) {
	const trimmed = value?.trim();
	if (!trimmed || trimmed.startsWith("${") && trimmed.endsWith("}")) return void 0;
	return value;
}
function hookSetting(name, env = process.env) {
	const optionKey = `${OPTION_PREFIX}${name}`;
	const option = filled(env[optionKey])?.trim();
	if (option) return option;
	if (name === "AGENTMEMORY_SECRET" && optionKey in env) return void 0;
	return filled(env[name]);
}
function hookAgentId() {
	return captureAgentId(hookSetting("AGENT_ID"));
}
function contextInjectionEnabled() {
	const name = "AGENTMEMORY_INJECT_CONTEXT";
	return (process.env[name] ?? readEnvFileValue(name)) === "true";
}
function endpointSettings(env = process.env) {
	const hostUrl = hookSetting("AGENTMEMORY_URL", env);
	const file = env.AGENTMEMORY_CREDENTIAL_MODE === "explicit" ? void 0 : readClientFileSettings(env.AGENTMEMORY_ENV_FILE);
	const url = hostUrl || file?.url || DEFAULT_URL;
	const fromFile = !hostUrl && !!file?.url;
	const inheritedUrl = filled(env.AGENTMEMORY_URL);
	const secret = inheritedUrl && inheritedUrl.replace(/\/+$/, "") !== url.replace(/\/+$/, "") && !(`${OPTION_PREFIX}AGENTMEMORY_SECRET` in env) ? void 0 : hookSetting("AGENTMEMORY_SECRET", env);
	return {
		url,
		fromFile,
		resolveSecret: () => {
			if (fromFile && new URL(url).href.replace(/\/+$/, "") !== DEFAULT_URL) {
				if (!isLoopbackUrl(url) || !secretTransportAllowed(url)) return "";
				return file.secret || managedDaemonSecret(url);
			}
			return resolveClientSecret(url, {
				...env,
				AGENTMEMORY_SECRET: secret
			}, file);
		}
	};
}
function resolveHookEndpoint(env = process.env) {
	const { url, resolveSecret } = endpointSettings(env);
	const blocked = !secretTransportAllowed(url);
	return {
		url,
		secret: blocked ? "" : resolveSecret(),
		blocked
	};
}
let blockedNoticeShown = false;
function reportBlockedTransport(endpoint) {
	if (!endpoint.blocked) return false;
	if (!blockedNoticeShown) {
		blockedNoticeShown = true;
		process.stderr.write("[agentmemory] AGENTMEMORY_URL must use HTTPS unless it is a loopback address. Nothing was sent.\n");
	}
	return true;
}
let rejectedLoginNoticeShown = false;
function reportRejectedLogin(status) {
	if (rejectedLoginNoticeShown || status !== 401 && status !== 403) return;
	rejectedLoginNoticeShown = true;
	process.stderr.write(`[agentmemory] The server rejected authentication (HTTP ${status}). Check AGENTMEMORY_SECRET.\n`);
}
function hookAuthHeaders(endpoint) {
	const h = { "Content-Type": "application/json" };
	if (endpoint.secret) h["Authorization"] = `Bearer ${endpoint.secret}`;
	return h;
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
//#region src/hooks/session-start.ts
function isSdkChildContext(payload) {
	if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
	if (!payload || typeof payload !== "object") return false;
	return payload.entrypoint === "sdk-ts";
}
const ENDPOINT = resolveHookEndpoint();
const REST_URL = ENDPOINT.url;
const INJECT_TIMEOUT_MS = 1500;
const REGISTER_TIMEOUT_MS = 800;
function authHeaders() {
	return hookAuthHeaders(ENDPOINT);
}
function isPlainTextHost() {
	return Boolean(process.env["FACTORY_PROJECT_DIR"] || process.env["DROID_PLUGIN_ROOT"]);
}
function wantsStructuredOutput(data) {
	if (process.env["DEVIN_PROJECT_DIR"] || data.prompt_id !== void 0) return true;
	return data.hook_event_name === "SessionStart" && !isPlainTextHost();
}
function contextPayload(data, context) {
	if (process.env["COPILOT_PLUGIN_ROOT"] && !data.hook_event_name) return JSON.stringify({ additionalContext: context });
	if (typeof data.cursor_version === "string" || data.hook_event_name === "sessionStart") return JSON.stringify({ additional_context: context });
	if (wantsStructuredOutput(data)) return JSON.stringify({ hookSpecificOutput: {
		hookEventName: "SessionStart",
		additionalContext: context
	} });
	return context;
}
async function main() {
	const payload = await readHookInput();
	if (!payload) return;
	const { data } = payload;
	if (isSdkChildContext(data) || isCaptureDeniedHere(data)) return;
	if (reportBlockedTransport(ENDPOINT)) return;
	const sessionId = data.session_id || data.sessionId || data.conversation_id || `ses_${Date.now().toString(36)}`;
	const cwd = hookCwd(data) || process.cwd();
	const project = resolveProject(cwd);
	const agentId = hookAgentId();
	const scope = {
		sessionId,
		project,
		...agentId ? {
			agentId,
			contextScope: "default"
		} : {}
	};
	const url = `${REST_URL}/agentmemory/session/start`;
	const inject = agentId !== "*" && contextInjectionEnabled();
	const init = {
		method: "POST",
		headers: authHeaders(),
		redirect: "error",
		signal: AbortSignal.timeout(inject ? INJECT_TIMEOUT_MS : REGISTER_TIMEOUT_MS),
		body: JSON.stringify({
			...scope,
			cwd
		})
	};
	if (!inject) {
		fetch(url, init).then((res) => reportRejectedLogin(res.status)).catch(() => {});
		return;
	}
	try {
		let res = await fetch(url, init);
		if (res.status === 409) {
			await res.body?.cancel();
			res = await fetch(`${REST_URL}/agentmemory/context`, {
				...init,
				body: JSON.stringify(scope)
			});
		}
		reportRejectedLogin(res.status);
		if (res.ok) {
			const result = await res.json();
			if (typeof result.context === "string" && result.context) process.stdout.write(contextPayload(data, result.context));
		}
	} catch {}
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=session-start.mjs.map