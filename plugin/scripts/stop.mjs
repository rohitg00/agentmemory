#!/usr/bin/env node
import { text } from "node:stream/consumers";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { opendirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { REST_URL, authHeaders, captureObservation, isDrainChild, runDrainChild, stripPrivateData, transportBlocked, withEventId } from "./_capture.mjs";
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
//#region src/capture/event-id.ts
const PROMPT_ID_FIELDS = ["prompt_id", "promptId"];
[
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
].filter((field) => !PROMPT_ID_FIELDS.includes(field));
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
function hookSessionId(host, codexTurns) {
	const ids = [
		host.session_id,
		host.sessionId,
		host.conversation_id
	];
	if (codexTurns) ids.push(host.thread_id, host.threadId);
	return ids.find((id) => typeof id === "string" && Boolean(id.trim())) ?? "unknown";
}
/** Bind only host-attested user prompts and final answers. Replays need no clock or text match. */
function codexEvent(project, sessionId, event, host) {
	const turnId = hostScalar(host, ["turn_id", "turnId"]);
	if (!turnId || !project || !sessionId || sessionId === "unknown" || internalCodexHost(host) || host.cancelled || host.canceled || host.aborted || host.interrupted || host.status && ![
		"completed",
		"final",
		"success"
	].includes(String(host.status)) || host.phase && !["final_answer", "final"].includes(String(host.phase))) return;
	if (event !== "prompt_submit" && event !== "stop") return;
	const content = event === "stop" ? host.last_assistant_message : host.prompt ?? host.userPrompt;
	if (typeof content !== "string" || !content.trim()) return;
	const role = event === "stop" ? "assistant" : "user";
	return {
		eventId: "evc_" + digest([JSON.stringify([
			project,
			sessionId,
			turnId,
			role,
			event
		])]),
		turn: {
			turnId,
			role,
			event
		}
	};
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
function codexHookEnabled(name) {
	return (process.env[name] ?? readEnvFileValue(name)) === "true";
}
//#endregion
//#region src/hooks/stop.ts
function isSdkChildContext(payload) {
	if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
	if (!payload || typeof payload !== "object") return false;
	return payload.entrypoint === "sdk-ts";
}
const OBSERVE_TIMEOUT_MS = 2e3;
const EXIT_CAP_MS = 3500;
const END_CAP_MS = 1500;
const REPLY_MAX_CHARS = 4e3;
function boundReply(reply) {
	const safe = stripPrivateData(reply);
	if (safe.length <= REPLY_MAX_CHARS) return { text: safe };
	let head = Math.ceil((REPLY_MAX_CHARS - 1) / 2);
	let tail = safe.length - (REPLY_MAX_CHARS - 1 - head);
	if (/[\uD800-\uDBFF]/.test(safe[head - 1])) head--;
	if (/[\uDC00-\uDFFF]/.test(safe[tail])) tail++;
	return {
		text: `${safe.slice(0, head)}\u2026${safe.slice(tail)}`,
		bytes: Buffer.byteLength(safe, "utf8")
	};
}
async function main() {
	if (isDrainChild()) return runDrainChild();
	const payload = await readHookInput();
	if (!payload) return;
	const { data } = payload;
	if (isSdkChildContext(data) || isCaptureDeniedHere(data)) return;
	const enabled = codexHookEnabled("AGENTMEMORY_CODEX_TURNS");
	const sessionId = hookSessionId(data, enabled);
	const cwd = hookCwd(data) || process.cwd();
	const project = resolveProject(cwd);
	const bound = enabled ? codexEvent(project, sessionId, "stop", data) : void 0;
	if (enabled && internalCodexHost(data)) return;
	const reply = data.last_assistant_message;
	if ((!enabled || !codexHost(data) || bound) && typeof reply === "string" && reply.trim()) {
		const capture = setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
		const bounded = bound && codexHookEnabled("AGENTMEMORY_RETAIN_TURN_TEXT") ? {
			text: stripPrivateData(reply),
			bytes: void 0
		} : boundReply(reply);
		const body = {
			hookType: "stop",
			sessionId,
			project,
			cwd,
			timestamp: (/* @__PURE__ */ new Date()).toISOString(),
			data: {
				...bound ? { turn_id: bound.turn.turnId } : {},
				last_assistant_message: bounded.text,
				...bounded.bytes === void 0 ? {} : { last_assistant_message_bytes: bounded.bytes }
			}
		};
		await captureObservation(bound ? {
			...body,
			eventId: bound.eventId
		} : withEventId(body, {}), OBSERVE_TIMEOUT_MS).catch(() => {});
		clearTimeout(capture);
	}
	setTimeout(() => process.exit(0), END_CAP_MS).unref();
	if (transportBlocked()) return;
	fetch(`${REST_URL}/agentmemory/session/end`, {
		redirect: "error",
		method: "POST",
		headers: authHeaders(),
		body: JSON.stringify({
			sessionId,
			project,
			agentId: hookAgentId(),
			final: false
		}),
		signal: AbortSignal.timeout(5e3)
	}).catch(() => {});
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=stop.mjs.map