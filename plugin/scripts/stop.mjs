#!/usr/bin/env node
import { execSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { REST_URL, authHeaders, captureObservation, isDrainChild, runDrainChild, stripPrivateData, transportBlocked, withEventId } from "./_capture.mjs";
import { lookup } from "node:dns";
import { request } from "node:http";
import { request as request$1 } from "node:https";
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
//#region src/hooks/_endpoint.ts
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
	const reply = data.last_assistant_message;
	if (typeof reply === "string" && reply.trim()) {
		const capture = setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
		const cwd = hookCwd(data) || process.cwd();
		const bounded = boundReply(reply);
		await captureObservation(withEventId({
			hookType: "stop",
			sessionId,
			project: resolveProject(cwd),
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
	fetchWithLoopbackPinning(`${REST_URL}/agentmemory/session/end`, {
		method: "POST",
		headers: authHeaders(),
		body: JSON.stringify({
			sessionId,
			final: false
		}),
		signal: AbortSignal.timeout(5e3)
	}).catch(() => {});
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=stop.mjs.map