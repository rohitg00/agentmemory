#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
//#region src/hooks/rovo-bridge.ts
const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const TOOL_NAME_MAP = new Map([
	["open_files", "read"],
	["expand_code_chunks", "read"],
	["create_file", "write"],
	["find_and_replace_code", "edit"],
	["grep", "grep"],
	["expand_folder", "glob"]
]);
const ARG_KEY_MAP = {
	folder_path: "path",
	content_pattern: "pattern"
};
const TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
function asObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function firstString(...values) {
	for (const v of values) if (typeof v === "string" && v.length > 0) return v;
}
function normalizeToolArgs(args) {
	if (!args) return {};
	const out = { ...args };
	for (const [from, to] of Object.entries(ARG_KEY_MAP)) if (out[to] === void 0 && args[from] !== void 0) out[to] = args[from];
	const paths = args["file_paths"];
	if (out["file_path"] === void 0 && Array.isArray(paths) && typeof paths[0] === "string") out["file_path"] = paths[0];
	return out;
}
function lastAssistantText(transcriptPath) {
	if (typeof transcriptPath !== "string" || !transcriptPath) return void 0;
	try {
		if (statSync(transcriptPath).size > TRANSCRIPT_MAX_BYTES) return void 0;
		const history = asObject(JSON.parse(readFileSync(transcriptPath, "utf8")))?.["message_history"];
		if (!Array.isArray(history)) return void 0;
		for (let i = history.length - 1; i >= 0; i--) {
			const message = asObject(history[i]);
			if (!message) continue;
			if (message["kind"] === "request") return void 0;
			if (message["kind"] !== "response" || !Array.isArray(message["parts"])) continue;
			const text = message["parts"].map(asObject).filter((part) => part?.["part_kind"] === "text" && typeof part["content"] === "string").map((part) => part["content"]).join("").trim();
			if (text) return text;
		}
	} catch {}
}
function base(raw) {
	return {
		...raw,
		session_id: firstString(raw["session_id"], raw["sessionId"]) ?? "unknown",
		cwd: firstString(raw["cwd"]) ?? process.cwd()
	};
}
function toolCapture(raw, call) {
	const rawName = firstString(call["tool_name"]);
	const out = {
		...base(raw),
		tool_input: normalizeToolArgs(asObject(call["tool_args"]))
	};
	if (rawName) {
		out["tool_name"] = TOOL_NAME_MAP.get(rawName) ?? rawName;
		out["native_tool_name"] = rawName;
	}
	const callId = firstString(call["tool_call_id"]);
	if (callId) out["tool_use_id"] = callId;
	return out;
}
function capturesFor(raw) {
	const attributes = asObject(raw["attributes"]) ?? {};
	switch (raw["hook_event_name"]) {
		case "on_session_start": return [{
			script: "session-start.mjs",
			payload: base(raw)
		}];
		case "on_user_prompt": {
			const prompt = firstString(attributes["user_prompt"]);
			return prompt ? [{
				script: "prompt-submit.mjs",
				payload: {
					...base(raw),
					prompt
				}
			}] : [];
		}
		case "on_tool_start": return (Array.isArray(attributes["tool_calls"]) ? attributes["tool_calls"] : []).flatMap((call) => {
			const entry = asObject(call);
			return entry ? [{
				script: "post-tool-use.mjs",
				payload: toolCapture(raw, entry)
			}] : [];
		});
		case "on_complete": {
			const reply = lastAssistantText(raw["transcript_path"]);
			return [{
				script: "stop.mjs",
				payload: {
					...base(raw),
					...reply ? { last_assistant_message: reply } : {}
				}
			}];
		}
		case "on_session_end": return [{
			script: "session-end.mjs",
			payload: base(raw)
		}];
		default: return [];
	}
}
function asciiJson(value) {
	return JSON.stringify(value).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
async function main() {
	process.stdin.setEncoding("utf8");
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	let raw;
	try {
		raw = JSON.parse(input);
	} catch {
		return;
	}
	const event = asObject(raw);
	if (!event) return;
	for (const { script, payload } of capturesFor(event)) spawnSync(process.execPath, [join(SCRIPTS_DIR, script)], {
		input: asciiJson(payload),
		stdio: [
			"pipe",
			"ignore",
			"ignore"
		],
		windowsHide: true
	});
}
if (process.argv[1] !== void 0 && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => void 0).then(() => {
	process.stdout.write("{}");
	process.exit(0);
});
//#endregion
export { capturesFor, lastAssistantText };

//# sourceMappingURL=rovo-bridge.mjs.map