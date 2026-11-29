#!/usr/bin/env node
import { lookup } from "node:dns";
import { request } from "node:http";
import { request as request$1 } from "node:https";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { execSync } from "node:child_process";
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
function readEnvFileValue(name) {
	let content;
	try {
		content = readFileSync(process.env["AGENTMEMORY_ENV_FILE"] || join(homedir(), ".agentmemory", ".env"), "utf-8");
	} catch {
		return "";
	}
	if (typeof content !== "string") return "";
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
function resolveClientSecret(baseUrl, env = process.env) {
	const fromEnv = usable(env[SECRET_KEY]);
	if (fromEnv) return fromEnv;
	if (env.AGENTMEMORY_CREDENTIAL_MODE === "explicit") return "";
	if (!isLoopbackUrl(baseUrl)) return "";
	return readEnvFileSecret() || readStoredSecret(env);
}
function canonicalSecretPath() {
	return join(homedir(), ".agentmemory", "secret");
}
//#endregion
//#region src/hooks/_endpoint.ts
const OPTION_PREFIX = "CLAUDE_PLUGIN_OPTION_";
const DEFAULT_URL = "http://localhost:3111";
function loopbackAddress(address) {
	const normalized = address.toLowerCase();
	const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
	return normalized === "::1" || /^127(?:\.\d{1,3}){3}$/.test(ipv4);
}
const pinnedLoopbackLookup = (hostname, options, callback) => {
	if (hostname !== "localhost.") {
		if (options.all) lookup(hostname, {
			...options,
			all: true
		}, (error, addresses) => callback(error, addresses));
		else lookup(hostname, {
			...options,
			all: false
		}, (error, address, family) => callback(error, address, family));
		return;
	}
	lookup(hostname, {
		...options,
		all: true
	}, (error, addresses) => {
		if (error) {
			callback(error, "", 0);
			return;
		}
		const first = addresses[0];
		if (!first || addresses.some((entry) => !loopbackAddress(entry.address))) {
			const failure = /* @__PURE__ */ new Error("localhost. did not resolve to a loopback address");
			failure.code = "ENOTFOUND";
			callback(failure, "", 0);
			return;
		}
		if (options.all) callback(null, addresses);
		else callback(null, first.address, first.family);
	});
};
function requestBody(body) {
	if (body === void 0 || body === null) return void 0;
	if (typeof body === "string") return body;
	if (body instanceof URLSearchParams) return body.toString();
	if (body instanceof ArrayBuffer) return Buffer.from(body);
	if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	throw new TypeError("unsupported request body for a pinned loopback request");
}
function responseHeaders(raw) {
	const headers = new Headers();
	for (const [name, value] of Object.entries(raw)) if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
	else if (value !== void 0) headers.set(name, value);
	return headers;
}
function pinnedLoopbackRequest(url, init) {
	let body;
	try {
		body = requestBody(init.body);
	} catch (error) {
		return Promise.reject(error);
	}
	return new Promise((resolve, reject) => {
		const headers = {};
		new Headers(init.headers).forEach((value, name) => {
			headers[name] = value;
		});
		let request$2;
		const abort = () => {
			request$2.destroy(new DOMException("The operation was aborted", "AbortError"));
		};
		const cleanup = () => init.signal?.removeEventListener("abort", abort);
		const fail = (error) => {
			cleanup();
			reject(error);
		};
		request$2 = (url.protocol === "https:" ? request$1 : request)(url, {
			method: init.method ?? "GET",
			headers,
			lookup: pinnedLoopbackLookup
		}, (response) => {
			const chunks = [];
			response.on("data", (chunk) => chunks.push(chunk));
			response.on("error", fail);
			response.on("end", () => {
				cleanup();
				const status = response.statusCode ?? 0;
				if (init.redirect === "error" && status >= 300 && status < 400) {
					reject(/* @__PURE__ */ new TypeError(`unexpected redirect: ${status}`));
					return;
				}
				resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), {
					status,
					statusText: response.statusMessage,
					headers: responseHeaders(response.headers)
				}));
			});
		});
		request$2.on("error", fail);
		if (init.signal?.aborted) queueMicrotask(abort);
		else init.signal?.addEventListener("abort", abort, { once: true });
		if (body !== void 0) request$2.write(body);
		request$2.end();
	});
}
function fetchWithLoopbackPinning(input, init = {}) {
	let url;
	try {
		url = new URL(input);
	} catch {
		return fetch(input, init);
	}
	if (url.hostname !== "localhost." || !["http:", "https:"].includes(url.protocol)) return fetch(input, init);
	return pinnedLoopbackRequest(url, init);
}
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
function resolveSettingSecret(url, env = process.env) {
	const secretEnv = { ...env };
	const explicit = hookSetting("AGENTMEMORY_SECRET", env);
	if (explicit === void 0) delete secretEnv["AGENTMEMORY_SECRET"];
	else secretEnv["AGENTMEMORY_SECRET"] = explicit;
	return resolveClientSecret(url, secretEnv);
}
function secretTransportAllowed(url) {
	try {
		return new URL(url).protocol === "https:" || isLoopbackUrl(url);
	} catch {
		return false;
	}
}
function pinLoopbackUrl(value) {
	try {
		const url = new URL(value);
		if (url.hostname === "localhost.") {
			url.hostname = "127.0.0.1";
			return url.href.replace(/\/$/, "");
		}
	} catch {}
	return value;
}
function resolveHookEndpoint(env = process.env) {
	const url = hookSetting("AGENTMEMORY_URL", env) || filled(readEnvFileValue("AGENTMEMORY_URL"))?.trim() || DEFAULT_URL;
	const transportUrl = pinLoopbackUrl(url);
	const secret = resolveSettingSecret(transportUrl, env);
	const blocked = !secretTransportAllowed(transportUrl);
	return {
		url,
		secret: blocked ? "" : secret,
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
function hookAuthHeaders(endpoint) {
	const h = { "Content-Type": "application/json" };
	if (endpoint.secret) h["Authorization"] = `Bearer ${endpoint.secret}`;
	return h;
}
//#endregion
//#region src/hooks/_project.ts
function resolveProject(cwd) {
	const explicit = process.env["AGENTMEMORY_PROJECT_NAME"];
	if (explicit && explicit.trim()) return explicit.trim();
	const dir = cwd && cwd.trim() ? cwd : process.cwd();
	try {
		const [top, gitDir, commonDir] = execSync("git rev-parse --show-toplevel --git-dir --git-common-dir", {
			cwd: dir,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			timeout: 500
		}).toString().trim().split(/\r?\n/);
		if (top) return basename(repositoryRoot(dir, top, gitDir, commonDir));
	} catch {}
	return basename(dir);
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
	const projectDir = process.env["DEVIN_PROJECT_DIR"] || process.env["CLAUDE_PROJECT_DIR"];
	if (projectDir && projectDir.trim()) return projectDir;
}
//#endregion
//#region src/hooks/session-start.ts
function isSdkChildContext(payload) {
	if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
	if (!payload || typeof payload !== "object") return false;
	return payload.entrypoint === "sdk-ts";
}
const INJECT_CONTEXT = process.env["AGENTMEMORY_INJECT_CONTEXT"] === "true";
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
	if (reportBlockedTransport(ENDPOINT)) return;
	const sessionId = data.session_id || data.sessionId || data.conversation_id || `ses_${Date.now().toString(36)}`;
	const cwd = hookCwd(data) || process.cwd();
	const project = resolveProject(cwd);
	const url = `${REST_URL}/agentmemory/session/start`;
	const init = {
		method: "POST",
		headers: authHeaders(),
		body: JSON.stringify({
			sessionId,
			project,
			cwd
		})
	};
	if (!INJECT_CONTEXT) {
		fetchWithLoopbackPinning(url, {
			...init,
			signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS)
		}).catch(() => {});
		return;
	}
	try {
		const res = await fetchWithLoopbackPinning(url, {
			...init,
			signal: AbortSignal.timeout(INJECT_TIMEOUT_MS)
		});
		if (res.ok) {
			const result = await res.json();
			if (result.context) process.stdout.write(contextPayload(data, result.context));
		}
	} catch {}
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=session-start.mjs.map