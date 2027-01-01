import { execSync, spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { isUtf8 } from "node:buffer";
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
//#region src/hooks/sdk-guard.ts
function isSdkChildContext(payload) {
	if (process.env.AGENTMEMORY_SDK_CHILD === "1") return true;
	if (!payload || typeof payload !== "object") return false;
	if (payload["entrypoint"] === "sdk-ts") return true;
	return false;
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
function safeSessionId(sessionId) {
	if (!hasLoneSurrogate(sessionId)) return sessionId;
	return `sess_utf16_${createHash("sha256").update(JSON.stringify(sessionId)).digest("hex").slice(0, 16)}`;
}
function safeAgentId(agentId) {
	if (!hasLoneSurrogate(agentId)) return agentId;
	return `agent_utf16_${createHash("sha256").update(JSON.stringify(agentId)).digest("hex").slice(0, 16)}`;
}
function capAgentId(raw) {
	return safeAgentId(raw.trim().slice(0, 128));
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
function hookAgentId(env = process.env) {
	const raw = hookSetting("AGENT_ID", env);
	return raw ? capAgentId(raw) : void 0;
}
function codexHookEnabled(name) {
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
//#region src/functions/privacy.ts
const PRIVATE_TAG_TOKEN_RE = /<private(?=\s|>)|<\/private\s*>/gi;
function quoteBefore(input, open) {
	while (open && /\s/.test(input[open - 1])) open--;
	const quote = input[open - 1];
	return quote === "\"" || quote === "'" || quote === "`" ? open - 1 : -1;
}
function expectsOperand(input, left) {
	if (left < 0) return false;
	while (left && /\s/.test(input[left - 1])) left--;
	const lead = input.slice(Math.max(0, left - 16), left);
	return /(?:\b(?:compare|if|when|unless|while|assert|return|throw|yield|case|await)|=>|&&|\|\||\?\?|[=(\[])$/i.test(lead);
}
function openerQuote(input, at) {
	const adjacent = quoteBefore(input, at);
	if (adjacent >= 0) return adjacent;
	for (let i = at - 1; i >= 0; i--) {
		const c = input[i];
		if (c === "<" || c === ">" || c === "\n" || c === "\r") break;
		if (c === "\"" || c === "'" || c === "`") return expectsOperand(input, i) ? i : -1;
	}
	return -1;
}
function quotedEnd(input, start) {
	let end = start + 1;
	while (end < input.length && input[end] !== input[start]) end += input[end] === "\\" ? 2 : 1;
	return end;
}
function directoryEnd(input, name, start, end) {
	if (!/^path\s*=/i.test(input.slice(name, start)) || !/^(?:[a-z]:\\|\\\\)/i.test(input.slice(start + 1, start + 4))) return -1;
	const literal = input.indexOf(input[start], start + 1);
	if (literal < 0 || literal === end || input[literal - 1] !== "\\" || /[<>\r\n]/.test(input.slice(start + 1, literal))) return -1;
	return literal;
}
function assignmentEnd(input, at) {
	const assignment = /[^\s"'<>/=]+\s*=\s*/y;
	assignment.lastIndex = at;
	return assignment.test(input) ? assignment.lastIndex : -1;
}
function wordEnd(input, at) {
	while (at < input.length && !/[\s<>]/.test(input[at])) at++;
	return at;
}
function openerEnd(input, at, limit = input.length) {
	while (at < limit) {
		if (/\s/.test(input[at])) {
			at++;
			continue;
		}
		if (input[at] === ">") return at;
		if (input[at] === "<") {
			if (/^<\/?private(?=\s|>)/i.test(input.slice(at, at + 10))) return -1;
			at++;
			continue;
		}
		const name = at;
		const value = assignmentEnd(input, at);
		if (value >= 0) {
			at = value;
			if (at >= limit) break;
			if (input[at] === "\"" || input[at] === "'") {
				const end = quotedEnd(input, at);
				const literal = directoryEnd(input, name, at, end);
				at = (literal >= 0 ? literal : end) + 1;
				continue;
			}
		}
		at = wordEnd(input, at);
	}
	return limit < input.length ? limit : -1;
}
function attributeEnd(input, name, start) {
	const end = quotedEnd(input, start);
	const literal = directoryEnd(input, name, start, end);
	if (literal < 0) return { end };
	const pathClose = openerEnd(input, literal + 1, Math.min(end, input.length));
	if (pathClose < 0) return { end };
	if (pathClose === end) return { end: literal };
	const empty = /\s*<\/private\s*>/iy;
	empty.lastIndex = pathClose + 1;
	if (empty.test(input)) return { end };
	const escapedClose = openerEnd(input, end + 1);
	if (escapedClose < 0) return {
		end: literal,
		publicEnd: end
	};
	if (/[\s>]/.test(input[end - 1]) && /<\/private\s*>/i.test(input.slice(pathClose + 1, end))) {
		const publicEnd = quotedEnd(input, end);
		const separated = escapedClose < publicEnd ? /\s/.test(input[escapedClose - 1]) : /\s/.test(input[publicEnd + 1] ?? "");
		if (publicEnd < input.length && separated) return {
			end: literal,
			publicEnd
		};
	}
	return { end };
}
function privateOpener(input, at, start, lastEnd) {
	if (input[start] === ">") return {
		at,
		end: start + 1,
		kind: "open"
	};
	const left = openerQuote(input, at);
	const outer = input[left];
	const expression = expectsOperand(input, left);
	let quotedValue = false;
	let publicEnd;
	let fragment = false;
	let comparison = false;
	let afterQuote = false;
	let simpleOperand = false;
	let clause = false;
	for (let i = start; i < input.length;) {
		if (input[i] === ">") {
			if (fragment && (!afterQuote || simpleOperand)) comparison ||= expression;
			return {
				at,
				end: i + 1,
				kind: fragment ? "fragment" : "open",
				comparison,
				bareOperator: fragment && !afterQuote,
				valueEnd: publicEnd
			};
		}
		if (input[i] === "<") {
			if (fragment || i > lastEnd) break;
			if (/^<private(?=\s|>)/i.test(input.slice(i, i + 9))) return {
				at,
				end: i,
				kind: "open"
			};
			i++;
			continue;
		}
		if (/\s/.test(input[i])) {
			i++;
			continue;
		}
		if (fragment) comparison ||= clause;
		const value = assignmentEnd(input, i);
		if (value >= 0) {
			if (fragment) {
				simpleOperand = false;
				afterQuote = true;
			}
			const name = i;
			i = value;
			const quote = input[i];
			if (quote === "\"" || quote === "'") {
				const { end, publicEnd: candidate } = attributeEnd(input, name, i);
				publicEnd ??= candidate;
				if (end >= input.length) return fragment ? void 0 : {
					at,
					end: input.length,
					kind: "open"
				};
				if (fragment && /<private(?=\s|>)/i.test(input.slice(i + 1, end))) return;
				quotedValue = true;
				i = end + 1;
				continue;
			}
		}
		const word = i;
		i = wordEnd(input, i);
		if (fragment && value < 0) {
			const name = input.slice(word, i);
			simpleOperand = !afterQuote && /^(?:[\p{L}_]|[+-]?\d+)$/u.test(name);
			afterQuote = true;
			clause = /^(?:if|when|then|where|while|unless|until|given|and|or|assert)$/i.test(name);
			comparison ||= /[.()[\]+:*?!\\/]/u.test(name);
		}
		if (outer && (input[i] !== ">" || expression)) {
			const token = input.slice(word, i);
			const quote = token.lastIndexOf(outer);
			if (quote >= 0 && /^[\p{P}]*$/u.test(token.slice(quote + 1))) {
				fragment = true;
				comparison ||= quote < token.length - 1;
			}
		}
	}
	return quotedValue && !fragment ? {
		at,
		end: input.length,
		kind: "open"
	} : void 0;
}
function unmatchedQuote(input, from, end, quote) {
	let start = -1;
	for (let i = from; i < end; i++) if (input[i] === "\\") {
		if (++i === end) return -1;
	} else if (input[i] === quote) {
		if (i > from && /[\p{L}\p{N}]/u.test(input[i - 1]) && (start < 0 || quote === "'" && /[\p{L}\p{N}]/u.test(input[i + 1] ?? ""))) continue;
		start = start < 0 ? i : -1;
	}
	if (start >= 0 && quote === "'" && input[end] !== quote && !/\s/.test(input[end - 1]) && /^(?:\d{2}s?|tis|twas|twill|em|cause|round)\b/i.test(input.slice(start + 1, start + 8))) return -1;
	return start;
}
function adjacentValueEnd(input, from, left, right, opener) {
	const quote = input[left];
	const start = unmatchedQuote(input, from, left, quote);
	if (start < from || start > from && !/[\s=:]/.test(input[start - 1])) return;
	const wrapped = opener && input[quoteBefore(input, opener.at)] === quote;
	if ((start > from || wrapped) && /\s/.test(input[left - 1])) return;
	if ((opener?.kind === "open" || opener?.comparison) && wrapped && start + 1 < left && !/[\p{L}\p{N}_]/u.test(input[right + 1] ?? "")) return right;
	let markup = false;
	for (let i = right + 1; i < input.length; i++) if (input[i] === "\\") i++;
	else if (input[i] === "<") markup = /[a-z]/i.test(input[i + 1] ?? "");
	else if (input[i] === ">") markup = false;
	else if (input[i] === quote) {
		if (/[\p{L}\p{N}_]/u.test(input[i + 1] ?? "") && !(markup && input.slice(right + 1, i).trimEnd().endsWith("="))) return;
		return i;
	}
	if (start === from && !/\s/.test(input[left - 1]) && /[\p{L}\p{N}_]/u.test(input[right + 1] ?? "")) return Infinity;
}
function privateTags(input, legacy) {
	const tokens = new RegExp(PRIVATE_TAG_TOKEN_RE.source, PRIVATE_TAG_TOKEN_RE.flags);
	const tags = [];
	const lastEnd = input.lastIndexOf(">");
	let from = 0;
	for (let m = tokens.exec(input); m; m = tokens.exec(input)) {
		const at = m.index;
		if (!m[0].startsWith("</")) if (legacy) {
			const end = input.indexOf(">", tokens.lastIndex);
			if (end === -1) break;
			tags.push({
				at,
				end: end + 1,
				kind: "open"
			});
			tokens.lastIndex = end + 1;
		} else {
			const tag = privateOpener(input, at, tokens.lastIndex, lastEnd);
			if (!tag) continue;
			tags.push(tag);
			tokens.lastIndex = tag.end;
		}
		else {
			const end = tokens.lastIndex;
			const left = legacy ? -1 : quoteBefore(input, at);
			let right = end;
			while (right < input.length && /\s/.test(input[right])) right++;
			const opener = tags.at(-1);
			const quote = input[right];
			if (left >= from && input[left] === quote) {
				const valueEnd = adjacentValueEnd(input, from, left, right, opener);
				if (valueEnd !== void 0) tags.push({
					at,
					end,
					kind: "boundary",
					valueEnd
				});
				tokens.lastIndex = right + 1;
			} else if (!legacy && (quote === "\"" || quote === "'" || quote === "`") && opener?.kind === "open" && unmatchedQuote(input, from, at, quote) >= 0) {
				if (quoteBefore(input, opener.at) < 0 && /\S/.test(input[right + 1] ?? "")) {
					const valueEnd = quotedEnd(input, right);
					if (valueEnd < input.length) tags.push({
						at,
						end,
						kind: "boundary",
						valueEnd
					});
				}
				tokens.lastIndex = right + 1;
			} else if (opener?.kind === "open" && opener.valueEnd !== void 0) tags.push({
				at,
				end,
				kind: "boundary",
				valueEnd: opener.valueEnd
			});
			else tags.push({
				at,
				end,
				kind: "close"
			});
		}
		from = tokens.lastIndex;
	}
	const operand = /\s*(?:[+-]?\d|=|[\p{L}_](?![\p{L}\p{N}_]))/uy;
	let possible = 0;
	let definite = 0;
	let nextFragment = Infinity;
	let independent = 0;
	let tentative;
	for (let i = tags.length - 1; i >= 0; i--) {
		const tag = tags[i];
		if (tag.kind !== "fragment") tentative = void 0;
		if (tag.kind === "close" || tag.kind === "boundary") {
			if (tag.kind === "boundary") tag.spare = tag.valueEnd < nextFragment ? independent : definite;
			else {
				definite++;
				independent++;
			}
			if (!tag.spare) possible++;
		} else {
			if (tag.kind === "fragment") {
				if (!possible && tentative && !tag.comparison) {
					tentative.spare = 0;
					possible++;
				}
				tag.spare = tag.comparison ? possible : Math.max(1, possible);
				nextFragment = quoteBefore(input, tag.at);
				if (possible) tentative = tag.comparison ? tag : void 0;
			} else definite = Math.max(0, definite - 1);
			operand.lastIndex = tag.end;
			if (!tag.comparison && !(tag.bareOperator && operand.test(input))) independent = Math.max(0, independent - 1);
			possible = Math.max(0, possible - 1);
		}
	}
	return tags;
}
function redactPrivateBlocks(input, legacy = false) {
	if (!input.includes("<")) return input;
	let out = "";
	let cursor = 0;
	let depth = 0;
	for (const tag of privateTags(input, legacy)) if (tag.kind === "open" || tag.kind === "fragment") {
		if (tag.kind === "fragment" && tag.spare <= depth) continue;
		if (depth++ === 0) out += input.slice(cursor, tag.at);
	} else if (depth) {
		if (tag.kind === "boundary" && tag.spare >= depth) continue;
		if (--depth === 0) {
			out += "[REDACTED]";
			cursor = tag.end;
		}
	}
	return depth ? out + "[REDACTED]" : out + input.slice(cursor);
}
const JSON_CREDENTIAL_RE = /("(?:api[_-]?key|(?:access|refresh|auth)[_-]?token|client[_-]?secret|private[_-]?key|secret|token|password|credential|auth(?:orization)?)"\s*:\s*")(?:[^"\\]|\\.)*"/gi;
const LEGACY_ASSIGNMENT = /(?:api[_-]?key|secret|token|password|credential|auth)[\s]*[=:]\s*["']?[A-Za-z0-9_\-/.+]{20,}["']?/gi;
const SECRET_PATTERN_SOURCES = [
	LEGACY_ASSIGNMENT,
	/Bearer\s+[A-Za-z0-9._\-+/=]{20,}/gi,
	/(?<![\p{L}\p{N}\p{M}_])sk-proj-[A-Za-z0-9\-_]{20,}/gu,
	/(?<![\p{L}\p{N}\p{M}_])(?:sk|pk|rk|ak)-[A-Za-z0-9][A-Za-z0-9\-_]{19,}/gu,
	/(?<![\p{L}\p{N}\p{M}_])sk-ant-[A-Za-z0-9\-_]{20,}/gu,
	/gh[pus]_[A-Za-z0-9]{36,}/g,
	/github_pat_[A-Za-z0-9_]{22,}/g,
	/xoxb-[A-Za-z0-9\-]+/g,
	/AKIA[0-9A-Z]{16}/g,
	/AIza[A-Za-z0-9\-_]{35}/g,
	/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
	/npm_[A-Za-z0-9]{36}/g,
	/glpat-[A-Za-z0-9\-_]{20,}/g,
	/dop_v1_[A-Za-z0-9]{64}/g
];
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const URL_CREDENTIALS_RE = /(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:"'<>]*:[^\s/?#@"'<>]+@/gi;
function stripPrivateData(input) {
	return stripSecrets(redactPrivateBlocks(input));
}
function normalizePromptCharacters(text) {
	return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").normalize("NFC");
}
function normalizeImportText(text) {
	return redactPrivateBlocks(normalizePromptCharacters(redactPrivateBlocks(text)));
}
function scrubCodexPrompt(text) {
	return redactSecrets(normalizeImportText(text), "codex");
}
function scrubHookPrompt(text) {
	const normalized = normalizeImportText(text);
	const prompt = redactSecrets(normalized, "codex");
	if (!prompt.includes("[REDACTED_SECRET]")) return { prompt };
	const tagged = redactSecrets(normalized, "codex", true);
	if (tagged.replace(/\0[qbs][12~]?/g, "") !== prompt) return { prompt };
	let maskKinds = "";
	for (const marker of tagged.matchAll(/\[REDACTED_SECRET(?:\0([qbs][12~]?))?\]/g)) {
		if (maskKinds.length >= 4095) break;
		maskKinds += marker[1]?.replace("1", "\"").replace("2", "'") ?? "?";
	}
	return maskKinds ? {
		prompt,
		maskKinds
	} : { prompt };
}
function stripSecrets(input) {
	return redactPass(input, "legacy", false);
}
function redactSecrets(input, mode, classify = false) {
	let text = input;
	for (let pass = 0; pass < 4; pass++) {
		const clean = redactPass(text, mode, classify);
		if (clean === text) return clean;
		text = redactPrivateBlocks(clean);
	}
	return "[REDACTED_SECRET]";
}
function maskHint(field, qualified) {
	const kind = qualified ? "q" : "b";
	if (field.length < 20) return kind;
	const previous = stripSecrets(field);
	const at = previous.indexOf("[REDACTED_SECRET]");
	if (at < 0 || at + 17 === previous.length) return kind;
	if (!qualified && at > 0) return kind;
	const quote = /[:=][ \t]*(["'])/.exec(field)?.[1];
	return kind + (quote === "\"" ? "1" : quote === "'" ? "2" : "~");
}
const TOKEN_ANNOTATION = /^token[ \t]*:[ \t]*((?:(?:Promise|Array|ReadonlyArray|Readonly|Set|Iterable)<)*)(?:number|boolean|string|bigint|symbol|object|unknown|never|void|any)((?:\[\]|>)*)[)}\]]*`?\.?$/;
function isTokenAnnotation(field) {
	const match = TOKEN_ANNOTATION.exec(field);
	if (!match) return false;
	const [, wrappers, suffix] = match;
	return wrappers.split("<").length === suffix.split(">").length;
}
function redactPass(input, mode, classify) {
	const standard = classify ? "[REDACTED_SECRET\0s]" : "[REDACTED_SECRET]";
	let result = input.replace(PRIVATE_KEY_BLOCK_RE, standard);
	result = result.replace(URL_CREDENTIALS_RE, standard + "@");
	result = result.replace(JSON_CREDENTIAL_RE, "$1" + standard + "\"");
	if (mode !== "legacy") result = result.replace(/\b([\w-]{1,64}[_-])?(?:password|passwd|api[_-]?key|token|secret|credential|auth(?:orization)?)[ \t]*[:=][ \t]*(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|(?:Bearer|Basic)\s+[^\s,;]+|[^\s,;]+)/gi, (field, qualifier) => {
		if (mode === "codex" && isTokenAnnotation(field)) return field;
		return classify ? "[REDACTED_SECRET\0" + maskHint(field, !!qualifier) + "]" : "[REDACTED_SECRET]";
	}).replace(/\b(?:Bearer|Basic)\s+[a-z0-9._~+\/=-]{8,}/gi, classify ? "[REDACTED_SECRET\0b]" : "[REDACTED_SECRET]");
	for (const source of SECRET_PATTERN_SOURCES) result = result.replace(source, classify && source === LEGACY_ASSIGNMENT ? "[REDACTED_SECRET]" : standard);
	return result;
}
function scrubRecord(value, options = {}) {
	const strip = options.strip ?? stripPrivateData;
	if (typeof value === "string") return strip(value);
	if (Array.isArray(value)) return value.map((item) => scrubRecord(item, options));
	if (value !== null && typeof value === "object") {
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return value;
		const entries = Object.entries(value).map(([key, item]) => [options.scrubKeys ? strip(key) : key, item]);
		const reserved = new Set(entries.map(([key]) => key));
		const used = /* @__PURE__ */ new Set();
		return Object.fromEntries(entries.map(([key, item]) => {
			let unique = key;
			if (used.has(unique)) {
				let suffix = 2;
				do
					unique = `${key}_${suffix++}`;
				while (reserved.has(unique) || used.has(unique));
			}
			used.add(unique);
			return [unique, scrubRecord(item, options)];
		}));
	}
	return value;
}
//#endregion
//#region src/capture/event-id.ts
const BACKFILL_PROMPT_LIMIT = 8e3;
const PROMPT_ID_FIELDS = ["prompt_id", "promptId"];
const HOST_ID_FIELDS = [
	"event_id",
	"eventId",
	"tool_use_id",
	"toolUseId",
	"tool_call_id",
	"toolCallId",
	"call_id",
	"callId",
	...PROMPT_ID_FIELDS,
	"message_id",
	"messageId"
];
const PER_EVENT_HOST_ID_FIELDS = HOST_ID_FIELDS.filter((field) => !PROMPT_ID_FIELDS.includes(field));
const HOST_TIME_FIELDS = [
	"timestamp",
	"ts",
	"created_at",
	"createdAt",
	"event_time"
];
function stableStringify(value) {
	if (value === void 0) return "null";
	if (value === null || typeof value !== "object") {
		const encoded = JSON.stringify(value);
		return encoded === void 0 ? "null" : encoded;
	}
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const obj = value;
	return `{${Object.keys(obj).filter((k) => obj[k] !== void 0).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}
function hostScalar(host, fields) {
	for (const field of fields) {
		const v = host[field];
		if (typeof v === "string" && v.trim()) return v.trim();
		if (typeof v === "number" && Number.isFinite(v)) return String(v);
	}
}
function digest(parts) {
	return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}
function promptText(host) {
	const prompt = host["prompt"] ?? host["userPrompt"];
	return typeof prompt === "string" ? prompt.replace(/\s+/g, " ").trim() : "";
}
function backfillPromptProof(scrubbedPrompt) {
	return `backfill:${digest(["session-end", promptText({ prompt: scrubbedPrompt })])}`;
}
function hasHostIdentity(host) {
	const source = host && typeof host === "object" ? host : {};
	return hostScalar(source, HOST_ID_FIELDS) !== void 0 || hostScalar(source, HOST_TIME_FIELDS) !== void 0;
}
function deriveEventId(hookType, sessionId, host, content) {
	const source = host && typeof host === "object" ? host : {};
	const promptId = hookType === "prompt_submit" ? hostScalar(source, PROMPT_ID_FIELDS) : void 0;
	const hostId = hostScalar(source, promptId ? PER_EVENT_HOST_ID_FIELDS : HOST_ID_FIELDS);
	if (hostId) return `evh_${digest([
		"host",
		sessionId,
		hookType,
		hostId
	])}`;
	if (promptId) return `evm_${digest([
		"prompt",
		sessionId,
		promptId,
		promptText(source)
	])}`;
	return `evc_${digest([
		"content",
		sessionId,
		hookType,
		hostScalar(source, HOST_TIME_FIELDS) ?? "",
		stableStringify(content)
	])}`;
}
function internalCodexHost(host) {
	return Boolean(host.entrypoint === "sdk-ts" || host.internal || host.is_internal || host.subagent || host.is_subagent || host.parent_thread_id || host.parentThreadId || host.source === "subagent" || typeof host.source === "object" && host.source && "subagent" in host.source);
}
function codexHost(host) {
	return internalCodexHost(host) || host.source === "codex" || host.client === "codex" || [
		"turn_id",
		"turnId",
		"thread_id",
		"threadId",
		"phase"
	].some((key) => key in host);
}
function originalHookSessionId(host, codexTurns) {
	const ids = [
		host.session_id,
		host.sessionId,
		host.conversation_id
	];
	if (codexTurns) ids.push(host.thread_id, host.threadId);
	return ids.find((id) => typeof id === "string" && Boolean(id.trim())) ?? "unknown";
}
function hookSessionId(host, codexTurns) {
	const id = originalHookSessionId(host, codexTurns);
	return codexTurns ? safeSessionId(id.trim()) : id;
}
function legacyTurnPromptId(project, sessionId, turnId) {
	return "evc_" + digest([JSON.stringify([
		project,
		sessionId,
		turnId,
		"user",
		"prompt_submit"
	])]);
}
function legacyTurnSlot(eventId, body, repaired = false) {
	const { hookType, project, sessionId, data } = body;
	if (typeof eventId !== "string" || !/^evc_[a-f0-9]{32}$/.test(eventId) || typeof project !== "string" || typeof sessionId !== "string" || !data || typeof data !== "object") return;
	const turn = hostScalar(data, ["turn_id", "turnId"]);
	if (!turn) return;
	if (hookType === "prompt_submit") return legacyTurnPromptId(project, sessionId, turn);
	if (hookType !== "stop" || !repaired && project === project.trim() && sessionId === sessionId.trim()) return;
	return "evc_" + digest([JSON.stringify([
		project,
		sessionId,
		turn,
		"assistant",
		"stop"
	])]);
}
function versionedTurn(eventId, body) {
	const prior = legacyTurnSlot(eventId, body);
	if (!prior) return;
	if (eventId !== prior) return "content";
	const { project, sessionId } = body;
	if (typeof project === "string" && project !== project.trim() || typeof sessionId === "string" && sessionId !== sessionId.trim()) return "padded";
}
function spoolDeliveryKey(eventId, body) {
	if (body.hookType !== "prompt_submit" || eventId !== legacyTurnSlot(eventId, body)) return eventId;
	const data = body.data;
	const prompt = data.prompt ?? data.userPrompt;
	return typeof prompt === "string" ? eventId + "\0" + digest([prompt]) : eventId;
}
/** Multiple user messages can share a turn. The final answer still has a single address. */
function codexEvent(project, sessionId, event, host) {
	const turnId = toWellFormedUtf16(hostScalar(host, ["turn_id", "turnId"]) ?? "");
	if (!turnId || !project || !sessionId || sessionId === "unknown" || internalCodexHost(host) || host.cancelled || host.canceled || host.aborted || host.interrupted || host.status && ![
		"completed",
		"final",
		"success"
	].includes(String(host.status)) || host.phase && !["final_answer", "final"].includes(String(host.phase))) return;
	if (event !== "prompt_submit" && event !== "stop") return;
	const content = event === "stop" ? host.last_assistant_message : host.prompt ?? host.userPrompt;
	if (typeof content !== "string" || !content.trim()) return;
	const role = event === "stop" ? "assistant" : "user";
	project = toWellFormedUtf16(project);
	sessionId = safeSessionId(sessionId);
	const identity = [
		project,
		sessionId,
		turnId,
		role,
		event
	];
	const legacyEventId = role === "user" ? legacyTurnPromptId(project, sessionId, turnId) : void 0;
	if (role === "user") identity.push(digest([scrubCodexPrompt(content).trim()]));
	return {
		eventId: "evc_" + digest([JSON.stringify(identity)]),
		legacyEventId,
		turn: {
			turnId,
			role,
			event
		}
	};
}
//#endregion
//#region src/capture/spool.ts
function isDeferredPrompt(code) {
	return code === "ambiguous_prompt" || code === "prompt_identity" || code === "handoff_capacity";
}
function rejectionBody(body) {
	let value = body;
	if (typeof value === "string") try {
		value = JSON.parse(value);
	} catch {
		return false;
	}
	if (!value || typeof value !== "object") return false;
	const record = value;
	if (record.status !== "rejected") return false;
	if (record.retryable !== true) return "rejected";
	return isDeferredPrompt(record.code) ? "retry-record" : false;
}
function observePath(body) {
	return versionedTurn(body.eventId, body) ? "/codex/observe" : "/observe";
}
function sendOutcome(status, body, request) {
	const prompt = request && versionedTurn(request.eventId, request);
	if (prompt && (status === 404 || status === 405)) return "retry-record";
	if (status >= 200 && status < 300) {
		if (prompt) try {
			const reply = typeof body === "string" ? JSON.parse(body) : body;
			const expected = prompt === "padded" ? codexEvent(String(request.project).trim(), String(request.sessionId).trim(), String(request.hookType), request.data)?.eventId : request.eventId;
			if (!expected || reply?.eventId !== expected) return "retry-record";
		} catch {
			return "retry-record";
		}
		return status === 200 || body?.status === "duplicate" ? "duplicate" : "delivered";
	}
	if (status === 413) return "rejected";
	if (status === 400 || status === 422 || status === 503) {
		const reason = rejectionBody(body);
		if (status === 503) return reason === "retry-record" ? reason : "retry";
		if (reason === "rejected") return reason;
	}
	return "retry";
}
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MIN_MAX_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_RETAINED_RECORD_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_AGE_HOURS = 168;
const LOCK_STALE_MS = 1e4;
const DRAIN_LOCK_STALE_MS = 12e4;
const DRAIN_SEND_WINDOW_MS = DRAIN_LOCK_STALE_MS - 2e4;
const ORPHAN_CLAIM_MS = 12e4;
const LOCK_WAIT_MS = 500;
const IMAGE_PLACEHOLDER = "[image dropped from capture spool]";
const BOOT_ID_RE = /^[A-Za-z0-9]{8,64}$/;
const SENT_FILE_RE = /^([A-Za-z0-9]{8,64})-(\d+)(?:\.held)?\.jsonl$/;
const SENT_BUCKET_MS = 1e3;
const MAX_DURABLE_AFTER_MS = 61 * 6e4;
function emptyStats() {
	return {
		spooled: 0,
		dropped: 0,
		droppedBytes: 0,
		expired: 0,
		delivered: 0,
		duplicates: 0,
		rejected: 0
	};
}
function positiveInt(raw, fallback) {
	if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
	const n = parseInt(raw.trim(), 10);
	return n > 0 ? n : fallback;
}
function spoolPolicy(env = process.env) {
	const retained = (env.AGENTMEMORY_RETAIN_TURN_TEXT ?? (env === process.env ? readEnvFileValue("AGENTMEMORY_RETAIN_TURN_TEXT") : "")) === "true";
	const maxBytes = Math.max(MIN_MAX_BYTES, positiveInt(env["AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES"], retained ? 100 * 1024 * 1024 : DEFAULT_MAX_BYTES));
	const maxAgeHours = positiveInt(env["AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS"], DEFAULT_MAX_AGE_HOURS);
	return {
		enabled: env["AGENTMEMORY_CAPTURE_SPOOL"] !== "false",
		maxBytes,
		maxAgeMs: maxAgeHours * 36e5,
		maxRecordBytes: retained ? Math.min(MAX_RETAINED_RECORD_BYTES, maxBytes) : Math.min(MAX_RECORD_BYTES, Math.floor(maxBytes / 4))
	};
}
function spoolDir(env = process.env) {
	const explicit = env["AGENTMEMORY_CAPTURE_SPOOL_DIR"];
	if (explicit && explicit.trim()) return resolve(explicit.trim());
	return join(resolveDataDir({
		args: [],
		env,
		adoptLegacy: false
	}).dataDir, "capture-spool");
}
function withQueueAgent(record, dir) {
	if (!/^endpoint-[0-9a-f]{64}$/.test(basename(dir))) return record;
	const { agentId } = record.body;
	if (typeof agentId === "string" && agentId.trim()) return record;
	return {
		...record,
		body: {
			...record.body,
			agentId: "dsh"
		}
	};
}
function spoolReadDirs(env = process.env) {
	const current = spoolDir(env);
	const explicit = env["AGENTMEMORY_CAPTURE_SPOOL_DIR"];
	if (explicit && explicit.trim()) return [current];
	const resolution = resolveDataDir({
		args: [],
		env
	});
	const legacy = join(resolution.ignoredLegacy ?? resolution.dataDir, "capture-spool");
	return legacy !== current && existsSync(legacy) ? [current, legacy] : [current];
}
const LOOPBACK = new Set([
	"localhost",
	"127.0.0.1",
	"::1",
	"[::1]",
	"0.0.0.0"
]);
function spoolTargetName(url) {
	try {
		const u = new URL(url);
		return `${LOOPBACK.has(u.hostname) ? "local" : u.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "_")}-${u.port || (u.protocol === "https:" ? "443" : "80")}`;
	} catch {
		return "local-3111";
	}
}
function compactName(name) {
	return "~" + createHash("sha256").update(name).digest("hex");
}
function spoolFile({ dir, name }, suffix) {
	return join(dir, (name.length + suffix.length <= 255 ? name : compactName(name)) + suffix);
}
function spoolPaths(url, dir = spoolDir()) {
	const target = {
		dir,
		name: spoolTargetName(url)
	};
	return {
		...target,
		file: spoolFile(target, ".jsonl"),
		lock: spoolFile(target, ".lock"),
		drainLock: spoolFile(target, ".drain.lock"),
		stats: spoolFile(target, ".stats.json")
	};
}
function promptPaths(paths) {
	const prompt = {
		...paths,
		name: paths.name + ".prompts"
	};
	prompt.file = spoolFile(prompt, ".jsonl");
	return prompt;
}
function queues(paths) {
	return [paths, promptPaths(paths)];
}
function queueFor(paths, rec) {
	return versionedTurn(rec.eventId, rec.body) ? promptPaths(paths) : paths;
}
function ensureDir(dir) {
	mkdirSync(dir, {
		recursive: true,
		mode: 448
	});
	try {
		chmodSync(dir, 448);
	} catch {}
}
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function tryLock(path, staleMs) {
	try {
		const fd = openSync(path, "wx", 384);
		writeSync(fd, `${process.pid}\n`);
		closeSync(fd);
		return true;
	} catch (err) {
		if (err.code !== "EEXIST") return false;
		try {
			if (Date.now() - statSync(path).mtimeMs > staleMs) unlinkSync(path);
		} catch {}
		return false;
	}
}
function releaseLock(path) {
	try {
		unlinkSync(path);
	} catch {}
}
function withLock(path, fn, waitMs = LOCK_WAIT_MS) {
	const deadline = Date.now() + waitMs;
	let locked = tryLock(path, LOCK_STALE_MS);
	while (!locked && Date.now() < deadline) {
		sleepSync(5);
		locked = tryLock(path, LOCK_STALE_MS);
	}
	const owns = locked ? ownsFile(path) : () => false;
	try {
		return fn(locked, owns);
	} finally {
		if (owns()) releaseLock(path);
	}
}
function readSpoolStats(paths) {
	try {
		const parsed = JSON.parse(readFileSync(paths.stats, "utf-8"));
		return {
			...emptyStats(),
			...parsed
		};
	} catch {
		return emptyStats();
	}
}
function writeStats(paths, patch) {
	const tmp = spoolFile(paths, `.stats.json.${process.pid}.tmp`);
	try {
		const stats = readSpoolStats(paths);
		patch(stats);
		writeFileSync(tmp, JSON.stringify(stats), { mode: 384 });
		renameSync(tmp, paths.stats);
	} catch {
		rmSync(tmp, { force: true });
	}
}
function fileSize(path) {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}
function withoutImage(body) {
	const data = body["data"];
	if (!data || typeof data !== "object" || Array.isArray(data)) return body;
	const d = data;
	if (d["image_data"] === void 0) return body;
	return {
		...body,
		data: {
			...d,
			image_data: IMAGE_PLACEHOLDER
		}
	};
}
function validPrivateAck(q) {
	if (!Array.isArray(q) || q.length !== 10) return false;
	const [session, project, cwd, timestamp, turn, prompt, shared, end, hashes, extra] = q;
	return [
		session,
		project,
		cwd,
		timestamp,
		turn,
		prompt
	].every((v) => typeof v === "string") && Number.isSafeInteger(shared) && shared >= 0 && shared <= prompt.length && Number.isSafeInteger(end) && end >= 10 && typeof hashes === "string" && /^[\w-]{86}$/.test(hashes) && !!extra && typeof extra === "object" && !Array.isArray(extra);
}
function packPrivateAck(rec) {
	const { eventId, hookType, sessionId, legacySessionJson, project, cwd, timestamp, data, ...body } = rec.body;
	if (eventId !== rec.eventId || hookType !== "prompt_submit" || versionedTurn(eventId, rec.body) !== "content") return;
	const { turn_id, prompt, queuedPrivateHint, ...extra } = data;
	if (!queuedPrivateHint || typeof queuedPrivateHint !== "object") return;
	const { digest, prefix, shared, end } = queuedPrivateHint;
	if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) || typeof prefix !== "string" || !/^[0-9a-f]{64}$/.test(prefix)) return;
	let session = sessionId;
	if (typeof legacySessionJson === "string") try {
		session = JSON.parse(legacySessionJson);
	} catch {
		return;
	}
	if (typeof session !== "string" || safeSessionId(session.trim()) !== sessionId || (session.trim() === session ? void 0 : JSON.stringify(session)) !== legacySessionJson) return;
	const hashes = Buffer.from(digest + prefix, "hex").toString("base64url");
	const q = [
		session,
		project,
		cwd,
		timestamp,
		turn_id,
		prompt,
		shared,
		end,
		hashes,
		extra
	];
	return validPrivateAck(q) ? {
		body,
		q
	} : void 0;
}
function unpackPrivateAck(rec, q) {
	if (!validPrivateAck(q)) throw new Error("Invalid private replay");
	const [session, project, cwd, timestamp, turn_id, prompt, shared, end, hashes, extra] = q;
	const hex = Buffer.from(hashes, "base64url").toString("hex");
	const queuedPrivateHint = {
		digest: hex.slice(0, 64),
		prefix: hex.slice(64),
		shared,
		end
	};
	rec.body = {
		...rec.body,
		eventId: rec.eventId,
		hookType: "prompt_submit",
		project,
		cwd,
		timestamp,
		sessionId: safeSessionId(session.trim()),
		...session !== session.trim() ? { legacySessionJson: JSON.stringify(session) } : {},
		data: {
			...extra,
			turn_id,
			prompt,
			queuedPrivateHint
		}
	};
	if (versionedTurn(rec.eventId, rec.body) !== "content") throw new Error("Invalid private replay ID");
}
function encodeRecord(rec, keepAttempts = false, limit = rec.ackBytes ?? Infinity) {
	if (rec.ackAtMs === void 0) return JSON.stringify(rec);
	const { v: _v, ackAtMs, ackBytes: _bytes, bootId, spooledAt, attempts, ...rest } = rec;
	const copy = {
		...rest,
		spooledAt: new Date(ackAtMs).toISOString(),
		...bootId ? {
			v: 1,
			bootId
		} : {},
		...attempts || keepAttempts ? { attempts } : {}
	};
	const at = Date.parse(spooledAt);
	const line = JSON.stringify({
		...copy,
		at
	});
	if (!Number.isFinite(limit) || Buffer.byteLength(line) + 1 <= limit) return line;
	const elapsed = (ackAtMs - at).toString(36);
	const minimal = {
		...rest,
		...packPrivateAck(rec),
		spooledAt: copy.spooledAt
	};
	const overhead = Buffer.byteLength(JSON.stringify({
		...minimal,
		at: ""
	})) + 1;
	const width = Math.max(1, Math.min(11, limit - overhead) - elapsed.length - 1);
	const count = Math.min(attempts, 36 ** width - 1).toString(36).padStart(width, "0");
	return JSON.stringify({
		...minimal,
		at: elapsed + "." + count
	});
}
function parseLines(text, onRecord, requireV1 = false) {
	const records = [];
	let corrupt = 0;
	const lines = text.split("\n");
	for (const [i, line] of lines.entries()) {
		if (!line.trim()) continue;
		try {
			const rec = JSON.parse(line);
			if (rec && typeof rec.eventId === "string" && rec.body && typeof rec.body === "object") {
				const earlyAck = rec.reason === void 0 && (rec.sent !== void 0 || rec.held !== void 0);
				if (requireV1 && rec.v !== 1 && (rec.v !== void 0 || rec.at === void 0 && !earlyAck)) {
					corrupt++;
					continue;
				}
				if (rec.at !== void 0) {
					if (rec.q !== void 0) {
						unpackPrivateAck(rec, rec.q);
						delete rec.q;
					}
					const ack = Date.parse(rec.spooledAt);
					const packed = typeof rec.at === "string" && /^(-?[0-9a-z]+)\.([0-9a-z]+)$/.exec(rec.at);
					const at = packed ? ack - parseInt(packed[1], 36) : rec.at;
					if (!Number.isFinite(ack) || typeof at !== "number" || !Number.isSafeInteger(at)) throw new Error("Invalid spool time");
					if (packed && packed[2]) {
						rec.attempts = parseInt(packed[2], 36) + (rec.attempts ?? 0);
						if (!Number.isSafeInteger(rec.attempts)) throw new Error("Invalid retry count");
					}
					rec.v = 1;
					rec.ackAtMs = ack;
					rec.spooledAt = new Date(at).toISOString();
					rec.attempts ??= 0;
					delete rec.at;
				} else if (earlyAck) {
					const ack = rec.held ?? rec.sent;
					if (typeof ack !== "number" || !Number.isSafeInteger(ack)) throw new Error("Invalid acknowledgment time");
					rec.ackAtMs = ack;
					rec.reason = rec.held !== void 0 ? "held" : "sent";
					rec.attempts = rec.attempts ?? rec.n ?? 0;
					delete rec.sent;
					delete rec.held;
					delete rec.n;
				}
				const bytes = Buffer.byteLength(line) + (i < lines.length - 1 ? 1 : 0);
				if (rec.ackAtMs !== void 0) rec.ackBytes = bytes;
				records.push(rec);
				onRecord?.(rec, bytes);
			} else corrupt++;
		} catch {
			corrupt++;
		}
	}
	return {
		records,
		corrupt
	};
}
function isExpired(rec, policy, now) {
	const at = rec.ackAtMs ?? Date.parse(rec.spooledAt);
	return Number.isFinite(at) && now - at > policy.maxAgeMs;
}
function serialize(records) {
	return records.map((rec) => encodeRecord(rec, !!rec.bootId)).join("\n") + (records.length ? "\n" : "");
}
function rewriteLocked(paths, contents, current, claim = false) {
	const tmp = join(paths.dir, `.spool-${randomUUID()}.tmp`);
	const fd = openSync(tmp, "wx", 384);
	try {
		try {
			writeFileSync(fd, contents);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		if (claim) utimesSync(tmp, 0, 0);
		if (current && !current()) throw new Error("Capture spool changed during expiry.");
		renameSync(tmp, paths.file);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}
function pruneExpiredLocked(paths, policy, owns, claim = false) {
	if (!existsSync(paths.file)) return 0;
	const sameFile = ownsFile(paths.file);
	const current = () => owns() && sameFile();
	let bytes;
	try {
		bytes = readFileSync(paths.file);
	} catch {
		return 0;
	}
	const now = Date.now();
	let kept = 0;
	let expired = 0;
	for (let start = 0; start < bytes.length;) {
		const lf = bytes.indexOf(10, start);
		const end = lf < 0 ? bytes.length : lf + 1;
		const line = bytes.subarray(start, end);
		const record = isUtf8(line) ? parseLines(line.toString("utf8"), void 0, true).records[0] : void 0;
		if (record && validQueueTime(record) && isExpired(record, policy, now)) expired++;
		else {
			if (kept !== start) bytes.copyWithin(kept, start, end);
			kept += end - start;
		}
		start = end;
	}
	if (!expired) return 0;
	if (!current()) throw new Error("Capture spool changed during expiry.");
	if (claim && !kept) unlinkSync(paths.file);
	else rewriteLocked(paths, bytes.subarray(0, kept), current, claim);
	return expired;
}
function validQueueTime(record) {
	if (typeof record.spooledAt !== "string") return false;
	const at = Date.parse(record.spooledAt);
	return Number.isFinite(at) && new Date(at).toISOString() === record.spooledAt;
}
function heldAfterExpiry(paths, policy, bytes, ownsAppend) {
	const held = heldBytes(paths);
	if (held + bytes <= policy.maxBytes) return held;
	const active = queues(paths);
	let expired = 0;
	for (const queue of active) expired += pruneExpiredLocked(queue, policy, ownsAppend);
	const files = active.flatMap((q) => eligibleClaims(q));
	if (files.length && tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS)) {
		const ownsDrain = ownsFile(paths.drainLock);
		try {
			for (const { file } of files) expired += pruneExpiredLocked({
				...paths,
				file
			}, policy, () => ownsDrain() && ownsAppend(), true);
		} finally {
			if (ownsDrain()) releaseLock(paths.drainLock);
		}
	}
	if (!ownsAppend()) throw new Error("Capture spool lock changed during expiry.");
	if (expired) writeStats(paths, (s) => void (s.expired += expired));
	return heldBytes(paths);
}
function delimiterBytes(file) {
	if (typeof file === "string") {
		if (!existsSync(file)) return 0;
		const fd = openSync(file, "r");
		try {
			return delimiterBytes(fd);
		} finally {
			closeSync(fd);
		}
	}
	const size = fstatSync(file).size;
	if (!size) return 0;
	const tail = Buffer.alloc(1);
	if (readSync(file, tail, 0, 1, size - 1) !== 1) throw new Error("Capture spool changed during append.");
	return tail[0] === 10 ? 0 : 1;
}
function appendLine(file, line, available, sync) {
	const fd = openSync(file, "a+", 384);
	try {
		if (delimiterBytes(fd)) {
			if (Buffer.byteLength(line) + 1 > available) return false;
			line = "\n" + line;
		}
		writeFileSync(fd, line);
		if (sync) fsyncSync(fd);
		return true;
	} finally {
		closeSync(fd);
	}
}
function appendSpool(url, eventId, body, reason, options = {}) {
	const policy = options.policy ?? spoolPolicy();
	if (!policy.enabled) return {
		spooled: false,
		dropped: "disabled"
	};
	const paths = spoolPaths(url, options.dir);
	const note = (dropReason, bytes) => {
		writeStats(paths, (s) => {
			s.dropped++;
			s.droppedBytes += bytes;
			s.lastDropAt = (/* @__PURE__ */ new Date()).toISOString();
			s.lastDropReason = dropReason;
		});
		return {
			spooled: false,
			dropped: dropReason
		};
	};
	try {
		ensureDir(paths.dir);
		const record = {
			v: 1,
			eventId,
			spooledAt: (/* @__PURE__ */ new Date()).toISOString(),
			reason,
			attempts: options.attempts ?? 0,
			body: scrubRecord(JSON.parse(JSON.stringify(body)), { scrubKeys: true })
		};
		let line = JSON.stringify(record) + "\n";
		if (Buffer.byteLength(line) > policy.maxRecordBytes) {
			record.body = withoutImage(record.body);
			line = JSON.stringify(record) + "\n";
		}
		const bytes = Buffer.byteLength(line);
		if (bytes > policy.maxRecordBytes) return note("too-large", bytes);
		return withLock(paths.lock, (locked, owns) => {
			const file = queueFor(paths, record).file;
			const held = locked ? heldAfterExpiry(paths, policy, bytes + 1, owns) : heldBytes(paths);
			if (locked && !owns()) return note("error", bytes);
			const over = held + bytes - policy.maxBytes;
			if (locked && held <= policy.maxBytes && over >= 0 && !drainInProgress(url, paths.dir)) {
				const need = over + delimiterBytes(file);
				if (need > 0) evictSent(paths, need, policy.maxRecordBytes);
			}
			const available = policy.maxBytes - heldBytes(paths);
			if (bytes > available) return note("full", bytes);
			if (locked && !owns()) return note("error", bytes);
			if (!appendLine(file, line, available, true)) return note("full", bytes);
			writeStats(paths, (s) => {
				s.spooled++;
				s.lastSpooledAt = record.spooledAt;
				s.lastSpoolReason = reason;
			});
			return { spooled: true };
		});
	} catch {
		return {
			spooled: false,
			dropped: "error"
		};
	}
}
function spoolEntries(dir) {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}
function* segments(paths, kind, entries = spoolEntries(paths.dir)) {
	const prefix = paths.name + kind;
	let compact;
	for (const entry of entries) {
		if (!entry.endsWith(".jsonl")) continue;
		const start = entry.startsWith("~") ? compact ??= compactName(paths.name) + kind : prefix;
		if (entry.startsWith(start)) yield {
			file: join(paths.dir, entry),
			suffix: entry.slice(start.length)
		};
	}
}
function listSent(paths, entries) {
	const sent = [];
	for (const { file, suffix } of segments(paths, ".sent-", entries)) {
		const match = suffix.match(SENT_FILE_RE);
		if (match) sent.push({
			file,
			bootId: match[1],
			dueAt: Number(match[2]),
			bytes: fileSize(file)
		});
	}
	return sent;
}
function listClaims(paths, entries) {
	const claims = [];
	for (const { file } of segments(paths, ".draining-", entries)) try {
		const stat = statSync(file);
		claims.push({
			file,
			bytes: stat.size,
			mtimeMs: stat.mtimeMs
		});
	} catch {}
	return claims;
}
function heldBytes(paths) {
	const entries = spoolEntries(paths.dir);
	let bytes = 0;
	for (const queue of queues(paths)) {
		bytes += fileSize(queue.file);
		for (const claim of listClaims(queue, entries)) bytes += claim.bytes;
		for (const seg of listSent(queue, entries)) bytes += seg.bytes;
	}
	return bytes;
}
function evictSent(paths, need, maxRecordBytes) {
	const files = [];
	const entries = spoolEntries(paths.dir);
	for (const seg of queues(paths).flatMap((queue) => listSent(queue, entries)).sort((a, b) => a.dueAt - b.dueAt)) {
		if (seg.file.endsWith(".held.jsonl")) continue;
		try {
			if (readFileSync(seg.file, "utf-8").split("\n").some((line) => line && (Buffer.byteLength(line) + 1 > maxRecordBytes || JSON.parse(line).reason === "held"))) continue;
		} catch {
			continue;
		}
		files.push(seg.file);
		need -= seg.bytes;
		if (need <= 0) break;
	}
	if (need > 0) return;
	for (const file of files) try {
		unlinkSync(file);
	} catch {}
}
function parseSentMark(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;
	const bootId = body["bootId"];
	const after = body["durableAfterMs"];
	if (typeof bootId !== "string" || !BOOT_ID_RE.test(bootId)) return null;
	if (typeof after !== "number" || !Number.isFinite(after) || after < 0) return null;
	return {
		bootId,
		durableAfterMs: Math.min(Math.ceil(after), MAX_DURABLE_AFTER_MS)
	};
}
function recoveryCopy(eventId, body, now, maxRecordBytes, mode, spooledAt) {
	const record = {
		v: 1,
		eventId,
		spooledAt: spooledAt ?? new Date(now).toISOString(),
		...mode !== "live" ? { ackAtMs: now } : {},
		reason: mode === "held" ? "held" : "sent",
		attempts: 0,
		body: scrubRecord(JSON.parse(JSON.stringify(body)), { scrubKeys: true })
	};
	let compact = encodeRecord(record, false, maxRecordBytes) + "\n";
	if (mode === "live" && Buffer.byteLength(compact) > maxRecordBytes) {
		record.body = withoutImage(record.body);
		compact = encodeRecord(record) + "\n";
	}
	return Buffer.byteLength(compact) <= maxRecordBytes ? record : null;
}
function saveRecoveryCopy(paths, copy, mark, policy, now, replacement) {
	if (!policy.enabled || !BOOT_ID_RE.test(mark.bootId)) return "skipped";
	try {
		ensureDir(paths.dir);
		const dueAt = Math.ceil((now + mark.durableAfterMs) / SENT_BUCKET_MS) * SENT_BUCKET_MS;
		const suffix = copy.reason === "held" ? ".held.jsonl" : ".jsonl";
		const file = spoolFile(queueFor(paths, copy), `.sent-${mark.bootId}-${dueAt}${suffix}`);
		const full = encodeRecord({
			...copy,
			bootId: mark.bootId
		}, true) + "\n";
		return withLock(paths.lock, (locked, owns) => {
			if (!locked || replacement && !replacement.valid()) return "failed";
			const bytes = Buffer.byteLength(full);
			const held = replacement ? heldBytes(paths) : heldAfterExpiry(paths, policy, bytes + 1, owns);
			const credit = replacement?.bytes ?? 0;
			const available = policy.maxBytes - held + credit;
			const delimiter = available <= bytes ? delimiterBytes(file) : 0;
			const budget = Math.min(policy.maxRecordBytes, available - delimiter);
			const limit = Math.max(credit - delimiter, budget);
			let line = full;
			if (Buffer.byteLength(line) > budget) {
				line = encodeRecord(copy, true) + "\n";
				if (copy.ackAtMs !== void 0 && Buffer.byteLength(line) > budget) line = encodeRecord(copy, false, limit) + "\n";
			}
			if (Buffer.byteLength(line) > limit || !owns()) return "failed";
			return appendLine(file, line, Math.max(credit, available), !!replacement?.bytes) ? "retained" : "failed";
		});
	} catch {
		return "failed";
	}
}
function retainSentOutcome(url, eventId, body, mark, options = {}) {
	const policy = options.policy ?? spoolPolicy();
	if (!policy.enabled || !BOOT_ID_RE.test(mark.bootId)) return "skipped";
	const now = options.now ?? Date.now();
	try {
		const copy = recoveryCopy(eventId, body, now, policy.maxRecordBytes, "live");
		return copy ? saveRecoveryCopy(spoolPaths(url, options.dir), copy, mark, policy, now) : "skipped";
	} catch {
		return "failed";
	}
}
function reconcileSent(url, bootId, options = {}) {
	const result = {
		released: 0,
		requeued: 0
	};
	if (!(options.policy ?? spoolPolicy()).enabled) return result;
	const paths = spoolPaths(url, options.dir);
	const now = options.now ?? Date.now();
	for (const queue of queues(paths)) for (const seg of listSent(queue)) {
		if (seg.bootId === bootId) {
			if (seg.dueAt > now) continue;
			try {
				unlinkSync(seg.file);
				result.released++;
			} catch {}
			continue;
		}
		if (options.releaseOnly) continue;
		const target = spoolFile(queue, `.draining-${process.pid}-${now}-${result.requeued}.jsonl`);
		try {
			renameSync(seg.file, target);
		} catch {
			continue;
		}
		try {
			utimesSync(target, 0, 0);
		} catch {}
		result.requeued++;
	}
	return result;
}
function claimFiles(paths, pendingFirst = false) {
	const claimed = eligibleClaims(paths).map((claim) => claim.file);
	if (fileSize(paths.file) > 0) {
		const target = spoolFile(paths, `.draining-${process.pid}-${Date.now()}.jsonl`);
		withLock(paths.lock, (locked) => {
			if (!locked) return;
			try {
				renameSync(paths.file, target);
				if (pendingFirst) claimed.unshift(target);
				else claimed.push(target);
			} catch {}
		});
	}
	return claimed;
}
function requeueLocked(paths, leftover) {
	if (leftover.length === 0) return;
	const existing = existsSync(paths.file) ? parseLines(readFileSync(paths.file, "utf-8")).records : [];
	rewriteLocked(paths, serialize([...leftover, ...existing]));
}
function requeueUnlocked(paths, leftover) {
	if (leftover.length === 0) return;
	const target = spoolFile(paths, `.draining-${process.pid}-${Date.now()}-requeue.jsonl`);
	const fd = openSync(target, "wx", 384);
	try {
		writeFileSync(fd, serialize(leftover));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try {
		utimesSync(target, 0, 0);
	} catch {}
}
function eligibleClaims(paths, now = Date.now()) {
	return listClaims(paths).filter((claim) => now - claim.mtimeMs > ORPHAN_CLAIM_MS);
}
function spoolHasRecords(url, dir) {
	return queues(spoolPaths(url, dir)).some((queue) => fileSize(queue.file) > 0 || eligibleClaims(queue).length > 0);
}
function drainInProgress(url, dir) {
	const paths = spoolPaths(url, dir);
	try {
		return Date.now() - statSync(paths.drainLock).mtimeMs < DRAIN_LOCK_STALE_MS;
	} catch {
		return false;
	}
}
function ownsFile(file, ttl) {
	const before = statSync(file, { throwIfNoEntry: false });
	return () => {
		if (!before || ttl && Date.now() - before.mtimeMs >= ttl) return false;
		try {
			const after = statSync(file);
			return before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.ctimeMs === after.ctimeMs && before.mtimeMs === after.mtimeMs;
		} catch {
			return false;
		}
	};
}
async function waitForDrainLock(paths) {
	const waiter = spoolFile(paths, ".drain.lock.next");
	const end = Date.now() + DRAIN_LOCK_STALE_MS + 1e3;
	const reserve = () => tryLock(waiter, DRAIN_LOCK_STALE_MS + 2e3);
	if (!reserve() && (existsSync(waiter) || !reserve())) return false;
	const ownsWait = ownsFile(waiter);
	try {
		while (Date.now() < end && ownsWait() && queues(paths).some((queue) => fileSize(queue.file) > 0)) {
			if (tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS)) return true;
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
		return false;
	} finally {
		if (ownsWait()) releaseLock(waiter);
	}
}
async function drainSpool(url, send, options = {}) {
	const policy = options.policy ?? spoolPolicy();
	const result = {
		claimed: 0,
		delivered: 0,
		duplicates: 0,
		rejected: 0,
		expired: 0,
		corrupt: 0,
		unreadable: 0,
		remaining: 0
	};
	const paths = spoolPaths(url, options.dir);
	const target = options.recovery ? spoolPaths(options.recovery.url, options.recovery.dir) : paths;
	const sameFile = paths.file === target.file;
	const migrating = options.replayRetained || options.recovery && url !== options.recovery.url;
	if (!existsSync(paths.dir)) return {
		...result,
		skipped: "empty"
	};
	try {
		ensureDir(paths.dir);
	} catch {}
	if (!tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS) && !(options.waitForDrain && await waitForDrainLock(paths))) return {
		...result,
		skipped: "locked"
	};
	const deadline = Date.now() + Math.min(options.deadlineMs || DRAIN_SEND_WINDOW_MS, DRAIN_SEND_WINDOW_MS);
	const ownsDrain = ownsFile(paths.drainLock, DRAIN_LOCK_STALE_MS);
	try {
		if (options.replayRetained && !sameFile) reconcileSent(url, null, {
			dir: paths.dir,
			policy
		});
		else if ((options.readCaptureStatus || options.replayRetained) && policy.enabled && queues(paths).some((queue) => listSent(queue).length)) {
			const status = await options.readCaptureStatus?.();
			if (!ownsDrain()) return {
				...result,
				skipped: "locked"
			};
			const mark = parseSentMark(status?.capture?.durability);
			if (mark || options.replayRetained) reconcileSent(url, mark?.bootId ?? null, {
				dir: paths.dir,
				policy,
				now: options.releaseOnlyThrough,
				releaseOnly: options.releaseOnlyThrough !== void 0
			});
		}
		const files = queues(paths).flatMap((queue) => claimFiles(queue, sameFile && options.replayRetained));
		if (files.length === 0) return {
			...result,
			skipped: "empty"
		};
		const records = [];
		const read = /* @__PURE__ */ new Map();
		for (const file of files) try {
			const valid = ownsFile(file);
			const parsed = parseLines(readFileSync(file, "utf-8"), (rec, bytes) => records.push({
				rec,
				bytes,
				valid
			}), !!options.recoverPrompt);
			result.corrupt += parsed.corrupt;
			read.set(file, valid);
		} catch {
			result.unreadable++;
		}
		result.claimed = records.length;
		if (options.recoverPrompt && (result.corrupt || result.unreadable)) return {
			...result,
			remaining: records.length,
			error: "Cannot read the complete capture queue."
		};
		const changedClaim = () => ({
			...result,
			remaining: records.length,
			error: "Capture spool claim changed during drain."
		});
		const seen = /* @__PURE__ */ new Set();
		const now = Date.now();
		const maxRecords = options.maxRecords ?? Number.POSITIVE_INFINITY;
		const leftover = [];
		const blocked = [];
		let stopped = false;
		let processed = 0;
		for (const { rec, bytes, valid } of records) {
			if (isExpired(rec, policy, now)) {
				if (options.recoverPrompt && !validQueueTime(rec)) leftover.push(rec);
				else result.expired++;
				continue;
			}
			const delivery = options.recoverPrompt ? options.recoverPrompt(withQueueAgent(rec, paths.dir)) : rec;
			if (!delivery) {
				leftover.push(rec);
				continue;
			}
			const id = spoolDeliveryKey(rec.eventId, rec.body);
			if (!options.recoverPrompt && seen.has(id)) {
				result.duplicates++;
				continue;
			}
			if (stopped || processed >= maxRecords || Date.now() >= deadline) {
				leftover.push(rec);
				continue;
			}
			if (options.eligible && (!await options.eligible(rec).catch(() => false) || Date.now() >= deadline)) {
				leftover.push(rec);
				continue;
			}
			if (!ownsDrain() || !valid()) return changedClaim();
			let outcome;
			let retry = rec;
			try {
				const replacement = {
					bytes: sameFile ? Math.min(bytes, MAX_RETAINED_RECORD_BYTES) : 0,
					valid: () => ownsDrain() && valid()
				};
				let limit = policy.maxRecordBytes;
				if (!sameFile) limit = Math.min(limit, policy.maxBytes - heldBytes(target));
				else if (migrating) limit = Math.min(limit, replacement.bytes);
				else limit = Math.max(limit, replacement.bytes);
				const hold = rec.reason === "held" || sameFile && bytes > policy.maxRecordBytes;
				const copy = policy.enabled && recoveryCopy(delivery.eventId, delivery.body, now, limit, hold ? "held" : "replay", delivery.spooledAt);
				if (policy.enabled && !copy) outcome = "deferred";
				else {
					processed++;
					const queued = withQueueAgent(delivery, paths.dir);
					const sent = await send({
						...queued,
						body: {
							...queued.body,
							spooledAt: delivery.spooledAt ?? null
						}
					});
					outcome = typeof sent === "string" ? sent : sent.outcome;
					if (copy && typeof sent !== "string" && sent.mark && (outcome === "delivered" || outcome === "duplicate")) {
						const writePolicy = sameFile && migrating ? {
							...policy,
							maxRecordBytes: limit
						} : policy;
						const acknowledged = Date.now();
						copy.ackAtMs = acknowledged;
						if (saveRecoveryCopy(target, copy, sent.mark, writePolicy, acknowledged, replacement) !== "retained") {
							if (!options.recoverPrompt) retry = {
								...copy,
								ackBytes: bytes
							};
							outcome = "deferred";
						}
					}
				}
			} catch (err) {
				outcome = "retry";
				result.error = err instanceof Error ? err.message : String(err);
			}
			if (outcome === "delivered" || outcome === "duplicate") seen.add(id);
			if (outcome === "delivered") result.delivered++;
			else if (outcome === "duplicate") result.duplicates++;
			else if (outcome === "rejected") result.rejected++;
			else if (outcome === "deferred") {
				result.error ??= "Recovery copy could not be retained. Check spool storage and AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES before retrying.";
				leftover.push(retry);
			} else if (outcome === "retry-record") blocked.push({
				...rec,
				attempts: (rec.attempts ?? 0) + 1
			});
			else {
				stopped = true;
				leftover.push({
					...rec,
					attempts: (rec.attempts ?? 0) + 1
				});
			}
		}
		for (const rec of blocked) leftover.push(rec);
		result.remaining = leftover.length;
		if (!withLock(paths.lock, (locked) => {
			if (!ownsDrain() || [...read.values()].some((valid) => !valid())) return false;
			const requeue = locked && !options.recoverPrompt ? requeueLocked : requeueUnlocked;
			const prompts = [], ordinary = [];
			for (const rec of leftover) (legacyTurnSlot(rec.eventId, rec.body) ? prompts : ordinary).push(rec);
			requeue(paths, ordinary);
			requeue(promptPaths(paths), prompts);
			for (const file of read.keys()) try {
				unlinkSync(file);
			} catch {}
			return true;
		}, 2e3)) return changedClaim();
		writeStats(paths, (s) => {
			s.delivered += result.delivered;
			s.duplicates += result.duplicates;
			s.rejected += result.rejected;
			s.expired += result.expired;
			s.lastDrainAt = (/* @__PURE__ */ new Date()).toISOString();
			s.lastDrainDelivered = result.delivered;
			s.lastDrainDuplicates = result.duplicates;
			s.lastDrainRejected = result.rejected;
			s.lastDrainRemaining = result.remaining;
			s.lastDrainUnreadable = result.unreadable;
			if (result.error) s.lastDrainError = result.error;
			else delete s.lastDrainError;
		});
		return result;
	} finally {
		if (ownsDrain()) releaseLock(paths.drainLock);
	}
}
//#endregion
//#region src/capture/client.ts
const RECOVERY_WARNING = "AgentMemory acknowledged the capture but could not save its recovery copy. Check spool storage and AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES.";
//#endregion
//#region src/hooks/_capture-filter.ts
const DEFAULT_DENY_PATTERNS = [
	"memory_*",
	"toolsearch",
	"listmcpresources",
	"fetchmcpresource"
];
function parseEnvList(raw) {
	if (!raw?.trim()) return void 0;
	return raw.split(/[,\s]+/).map((part) => part.trim()).filter(Boolean);
}
function bareToolName(toolName) {
	const trimmed = toolName.trim();
	if (/^mcp__/i.test(trimmed)) {
		const parts = trimmed.split("__");
		if (parts.length >= 3) return parts[parts.length - 1];
	}
	return trimmed;
}
function normalizePattern(pattern) {
	return pattern.trim().toLowerCase();
}
function matchesPattern(toolName, pattern) {
	const bare = bareToolName(toolName).toLowerCase();
	const full = toolName.trim().toLowerCase();
	const pat = normalizePattern(pattern);
	if (!pat.includes("*")) return bare === pat || full === pat;
	const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`^${escaped.replace(/\*/g, ".*")}$`);
	return re.test(bare) || re.test(full);
}
function matchesAny(toolName, patterns) {
	return patterns.some((pattern) => matchesPattern(toolName, pattern));
}
function shouldCaptureTool(toolName, nativeName) {
	if (typeof toolName !== "string" || !toolName.trim()) return true;
	const names = typeof nativeName === "string" && nativeName.trim() ? [toolName, nativeName] : [toolName];
	const allow = parseEnvList(process.env["AGENTMEMORY_CAPTURE_ALLOW"]);
	if (allow) return names.some((name) => matchesAny(name, allow));
	const deny = [...DEFAULT_DENY_PATTERNS, ...parseEnvList(process.env["AGENTMEMORY_CAPTURE_DENY"]) ?? []];
	return !names.some((name) => matchesAny(name, deny));
}
function captureOutputMax() {
	const raw = process.env["AGENTMEMORY_CAPTURE_OUTPUT_MAX"];
	if (!raw?.trim()) return 8e3;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 8e3;
}
function cut(value, max) {
	if (value.length <= max) return value;
	const end = /[\uD800-\uDBFF]/.test(value[max - 1] ?? "") ? max - 1 : max;
	return value.slice(0, end);
}
function truncateText(value, max) {
	if (value.length <= max) return value;
	return cut(stripPrivateData(value), max);
}
const JSON_WHITESPACE_ESCAPES = {
	n: "\n",
	r: "\r",
	t: "	"
};
const SECRET_KEY_SUFFIXES = [
	"apikey",
	"secret",
	"token",
	"password",
	"passwd",
	"credential",
	"credentials"
];
const SECRET_KEY_WORDS = new Set(["auth", "authorization"]);
function isSecretKeyName(key) {
	if (!/^[\w.-]{1,64}$/.test(key)) return false;
	const words = key.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/([A-Za-z])(\d)/g, "$1_$2").toLowerCase().split(/[_.\-\d]+/).filter(Boolean);
	return words.some((word, i) => SECRET_KEY_WORDS.has(word) || SECRET_KEY_SUFFIXES.some((suffix) => word.endsWith(suffix)) || word === "api" && words[i + 1] === "key");
}
function redactSecretKeys(value) {
	if (Array.isArray(value)) return value.map(redactSecretKeys);
	if (value === null || typeof value !== "object") return value;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return value;
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item === "string" && item && isSecretKeyName(key) ? "[REDACTED_SECRET]" : redactSecretKeys(item)]));
}
function scrubSecrets(value) {
	return scrubRecord(redactSecretKeys(value), {
		scrubKeys: true,
		strip: stripSecrets
	});
}
function redactSerialized(serialized) {
	return stripPrivateData(serialized.replace(/\\([\\nrt])/g, (escape, c) => JSON_WHITESPACE_ESCAPES[c] ?? escape)).replace(/[\n\r\t]/g, (c) => JSON.stringify(c).slice(1, -1));
}
function truncateJson(value, max) {
	const str = JSON.stringify(value);
	if (str.length <= max) return str;
	return cut(redactSerialized(JSON.stringify(scrubSecrets(value))), max);
}
function truncateWithSuffix(value, max, suffix) {
	const safe = stripPrivateData(value);
	if (safe.length <= max) return safe;
	return max <= suffix.length ? suffix.slice(0, max) : cut(safe, max - suffix.length) + suffix;
}
function truncateCaptureOutput(value, max) {
	if (typeof value === "string" && value.length > max) return truncateWithSuffix(value, max, "\n[...truncated]");
	if (typeof value === "object" && value !== null) {
		if (JSON.stringify(value).length > max) return truncateWithSuffix(redactSerialized(JSON.stringify(scrubSecrets(value))), max, "...[truncated]");
		return value;
	}
	return value;
}
//#endregion
//#region src/hooks/_capture.ts
const ENDPOINT = resolveHookEndpoint();
const REST_URL = ENDPOINT.url;
const DRAIN_CHILD_ENV = "AGENTMEMORY_CAPTURE_DRAIN_CHILD";
const DRAIN_MAX_RECORDS = 500;
const DRAIN_DEADLINE_MS = 2e4;
const DRAIN_REQUEST_TIMEOUT_MS = 5e3;
async function runCaptureHook(handle) {
	try {
		if (isDrainChild()) {
			await runDrainChild();
			return;
		}
		const payload = await readHookInput();
		if (!payload || isSdkChildContext(payload.data) || isCaptureDeniedHere(payload.data)) return;
		await handle(payload.data, payload.input);
	} catch {
		process.exit(0);
	}
}
function captureAddress(data) {
	const cwd = hookCwd(data) || process.cwd();
	return {
		sessionId: hookSessionId(data, false),
		project: resolveProject(cwd),
		cwd
	};
}
function turnContext(data, hook) {
	const enabled = codexHookEnabled("AGENTMEMORY_CODEX_TURNS");
	const sessionId = hookSessionId(data, enabled);
	const cwd = hookCwd(data) || process.cwd();
	const folder = resolveProject(cwd);
	const project = enabled ? folder.trim() : folder;
	const bound = enabled ? codexEvent(project, sessionId, hook, data) : void 0;
	return {
		enabled,
		sessionId,
		cwd,
		project,
		folder,
		bound,
		original: bound ? originalHookSessionId(data, enabled) : sessionId
	};
}
function sendObservation(body, timeoutMs) {
	captureObservation(body, timeoutMs);
	setTimeout(() => process.exit(0), timeoutMs + 500).unref();
}
function authHeaders() {
	return hookAuthHeaders(ENDPOINT);
}
function transportBlocked() {
	return reportBlockedTransport(ENDPOINT);
}
function withEventId(body, host, content, options = {}) {
	const source = options.stable || hasHostIdentity(host) ? host : {
		...host,
		timestamp: body.timestamp
	};
	return {
		...body,
		eventId: deriveEventId(body.hookType, body.sessionId, source, content ?? body.data)
	};
}
function largeTurn(body, encoded) {
	return Boolean(body.data?.turn_id) && Buffer.byteLength(encoded) > 256 * 1024;
}
async function post(body, timeoutMs, encoded = JSON.stringify(body)) {
	if (transportBlocked()) throw new Error("insecure transport");
	const res = await fetch(`${REST_URL}/agentmemory${observePath(body)}`, {
		redirect: "error",
		method: "POST",
		headers: authHeaders(),
		body: encoded,
		signal: AbortSignal.timeout(isDrainChild() && largeTurn(body, encoded) ? 25e3 : timeoutMs)
	});
	const text = await res.text().catch(() => "");
	if ((res.status === 413 || text.includes("turn_text_too_large")) && String(body.eventId).startsWith("evc_")) process.stderr.write("[agentmemory] Codex turn omitted: input exceeds the capture limit.\n");
	const outcome = sendOutcome(res.status, text, body);
	let mark = null;
	if (outcome === "delivered" || outcome === "duplicate") try {
		mark = parseSentMark(JSON.parse(text));
	} catch {}
	return {
		outcome,
		mark,
		status: res.status
	};
}
let warnedRecovery = false;
function keepUntilDurable(eventId, body, mark, deadline) {
	const policy = spoolPolicy();
	if (!policy.enabled) return 0;
	const { requeued } = reconcileSent(REST_URL, mark.bootId, { policy });
	const save = () => retainSentOutcome(REST_URL, eventId, body, mark, { policy });
	let saved = save();
	if (saved === "failed" && Date.now() < deadline) saved = save();
	if (saved !== "retained" && !warnedRecovery) {
		warnedRecovery = true;
		process.stderr.write(`[agentmemory] ${RECOVERY_WARNING}\n`);
	}
	return requeued;
}
function startDrainChild(followUp = false) {
	if (process.env[DRAIN_CHILD_ENV] === "1") return;
	if (!process.argv[1] || !followUp && drainInProgress(REST_URL)) return;
	try {
		const child = spawn(process.execPath, [process.argv[1]], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			env: {
				...process.env,
				[DRAIN_CHILD_ENV]: "1"
			}
		});
		child.on("error", () => {});
		child.unref();
	} catch {}
}
async function captureObservation(body, timeoutMs) {
	if (transportBlocked()) return "dropped";
	const eventId = body.eventId ?? deriveEventId(body.hookType, body.sessionId, null, body.data);
	const agentId = hookAgentId();
	const payload = {
		...body,
		eventId,
		...agentId ? { agentId } : {}
	};
	const queue = (reason) => {
		if (appendSpool(REST_URL, eventId, payload, reason).spooled) return "spooled";
		if (eventId.startsWith("evc_")) process.stderr.write("[agentmemory] Codex turn was not delivered or spooled.\n");
		return "dropped";
	};
	const encoded = JSON.stringify(payload);
	if (largeTurn(payload, encoded) && spoolPolicy().enabled) {
		if (appendSpool(REST_URL, eventId, payload, "large-turn").spooled) {
			startDrainChild(true);
			return "spooled";
		}
	}
	const deadline = Date.now() + timeoutMs;
	let result;
	try {
		result = await post(payload, timeoutMs, encoded);
	} catch (err) {
		const name = err instanceof Error ? err.name : "";
		return queue(name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable");
	}
	const { outcome, mark, status } = result;
	reportRejectedLogin(status);
	if (outcome === "retry" || outcome === "retry-record") return queue(status >= 500 ? "server-error" : `http-${status}`);
	if ((mark ? keepUntilDurable(eventId, payload, mark, deadline) : 0) > 0 || spoolReadDirs().some((dir) => spoolHasRecords(REST_URL, dir))) startDrainChild();
	return outcome;
}
function isDrainChild() {
	return process.env[DRAIN_CHILD_ENV] === "1";
}
async function runDrainChild() {
	for (const dir of spoolReadDirs()) await drainSpool(REST_URL, (record) => post({
		...record.body,
		eventId: record.eventId
	}, DRAIN_REQUEST_TIMEOUT_MS), {
		dir,
		recovery: { url: REST_URL },
		maxRecords: DRAIN_MAX_RECORDS,
		deadlineMs: DRAIN_DEADLINE_MS,
		waitForDrain: true
	}).catch(() => void 0);
}
//#endregion
export { BACKFILL_PROMPT_LIMIT, REST_URL, authHeaders, backfillPromptProof, captureAddress, captureObservation, captureOutputMax, codexHookEnabled, codexHost, hookAgentId, internalCodexHost, isDrainChild, legacyTurnSlot, runCaptureHook, runDrainChild, scrubHookPrompt, sendObservation, shouldCaptureTool, stripPrivateData, transportBlocked, truncateCaptureOutput, truncateJson, truncateText, turnContext, withEventId };

//# sourceMappingURL=_capture.mjs.map