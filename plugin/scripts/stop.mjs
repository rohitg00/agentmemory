#!/usr/bin/env node
import { execSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { REST_URL, authHeaders, captureObservation, isDrainChild, runDrainChild, stripPrivateData, transportBlocked, withEventId } from "./_capture.mjs";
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
	const id = normalizeAgentId(raw)?.trimEnd();
	return id && id !== "*" ? id : void 0;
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
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	let data;
	try {
		data = JSON.parse(input);
	} catch {
		return;
	}
	if (!data || typeof data !== "object") return;
	if (isSdkChildContext(data)) return;
	const sessionId = data.session_id || data.sessionId || data.conversation_id || "unknown";
	const cwd = hookCwd(data) || process.cwd();
	const project = resolveProject(cwd);
	const reply = data.last_assistant_message;
	if (typeof reply === "string" && reply.trim()) {
		const capture = setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
		const bounded = boundReply(reply);
		await captureObservation(withEventId({
			hookType: "stop",
			sessionId,
			project,
			cwd,
			timestamp: (/* @__PURE__ */ new Date()).toISOString(),
			data: {
				last_assistant_message: bounded.text,
				...bounded.bytes === void 0 ? {} : { last_assistant_message_bytes: bounded.bytes }
			}
		}, {}), OBSERVE_TIMEOUT_MS).catch(() => {});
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