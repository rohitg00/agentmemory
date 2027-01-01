#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { BACKFILL_PROMPT_LIMIT, REST_URL, authHeaders, backfillPromptProof, captureAddress, captureObservation, hookAgentId, runCaptureHook, stripPrivateData, transportBlocked, truncateText, withEventId } from "./_capture.mjs";
//#region src/capture/harness-text.ts
const HARNESS_TEXT = /^(?:(?:Another Claude session sent a message(?: while you were working)?:\s*)?<(?:agent-message|teammate-message|cross-session-message)(?=[\s>])|<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|task-notification|system-reminder|ci-monitor-event|scheduled-task)(?=[\s>])|\[[A-Z -]+ - NOT USER INPUT\]|\[Request interrupted)/;
//#endregion
//#region src/hooks/session-end.ts
function userTexts(msg, unwrap) {
	if (msg.type === "api-request-blob" || msg.isSidechain || msg.isMeta || msg.isCompactSummary) return [];
	if (msg.type === "attachment") {
		const queued = msg.attachment;
		if (queued?.type !== "queued_command" || queued.commandMode !== "prompt" || queued.origin?.kind !== "human") return [];
		const prompt = turnTexts(queued.prompt).join("\n\n").trim();
		return prompt ? [prompt] : [];
	}
	if (msg.role !== "user" && msg.type !== "user" && msg.message?.role !== "user") return [];
	return turnTexts(msg.message?.content).map((text) => promptText(text, unwrap)).filter(Boolean);
}
function promptText(raw, unwrap) {
	const m = unwrap ? raw.match(/<user_query>\n?([\s\S]*?)\n?<\/user_query>/) : null;
	const text = (m ? m[1] : raw).trim();
	return HARNESS_TEXT.test(text) ? "" : text;
}
function turnTexts(content) {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	const texts = [];
	for (const block of content) if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
	return texts;
}
const MAX_BACKFILL_PROMPTS = 50;
function linePrompts(line, limit) {
	if (!line.trim()) return [];
	let parsed;
	try {
		parsed = JSON.parse(line);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object") return [];
	const msg = parsed;
	if (msg.type === "USER_INPUT" && msg.source === "USER_EXPLICIT" && typeof msg.content === "string") {
		const match = msg.content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
		const text = (match ? match[1] : msg.content).trim();
		return text ? [{ prompt: truncateText(text, BACKFILL_PROMPT_LIMIT) }] : [];
	}
	const promptId = typeof msg.promptId === "string" ? msg.promptId : void 0;
	const texts = userTexts(msg, !promptId);
	const timestamp = typeof msg.timestamp === "string" ? msg.timestamp : void 0;
	return (promptId ? [texts.join("\n\n")].filter(Boolean) : texts).slice(0, limit).map((text) => {
		const scrubbed = text.length > BACKFILL_PROMPT_LIMIT ? stripPrivateData(text) : text;
		return {
			prompt: truncateText(text, BACKFILL_PROMPT_LIMIT),
			promptId,
			fullText: text,
			proof: scrubbed.length > BACKFILL_PROMPT_LIMIT ? backfillPromptProof(scrubbed) : void 0,
			timestamp
		};
	});
}
function decodeRecord(parts) {
	const text = Buffer.concat(parts).toString("utf8");
	return text.endsWith("\r") ? text.slice(0, -1) : text;
}
async function* jsonlRecords(path) {
	const stream = createReadStream(path);
	let parts = [];
	try {
		for await (const chunk of stream) {
			let start = 0;
			for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
				parts.push(chunk.subarray(start, end));
				yield decodeRecord(parts);
				parts = [];
				start = end + 1;
			}
			if (start < chunk.length) parts.push(chunk.subarray(start));
		}
		if (parts.length > 0) yield decodeRecord(parts);
	} finally {
		stream.destroy();
	}
}
async function extractTranscriptPrompts(data) {
	const path = data.transcript_path;
	if (typeof path !== "string" || !path.endsWith(".jsonl")) return [];
	const prompts = [];
	try {
		for await (const record of jsonlRecords(path)) {
			prompts.push(...linePrompts(record, MAX_BACKFILL_PROMPTS - prompts.length));
			if (prompts.length >= MAX_BACKFILL_PROMPTS) break;
		}
	} catch {
		return [];
	}
	return prompts;
}
const WORKER_ENV = "AGENTMEMORY_SESSION_END_WORKER";
function handOff(input) {
	if (process.env[WORKER_ENV] === "1" || !process.argv[1]) return Promise.resolve(false);
	return new Promise((resolve) => {
		try {
			const child = spawn(process.execPath, [process.argv[1]], {
				detached: true,
				stdio: [
					"pipe",
					"ignore",
					"ignore"
				],
				windowsHide: true,
				env: {
					...process.env,
					[WORKER_ENV]: "1"
				}
			});
			child.on("error", () => resolve(false));
			child.stdin.on("error", () => resolve(false));
			child.once("spawn", () => {
				child.stdin.end(input, () => {
					child.unref();
					resolve(true);
				});
			});
		} catch {
			resolve(false);
		}
	});
}
runCaptureHook(async (data, input) => {
	if (data.hook_event_name === "SessionEnd" && await handOff(input)) return;
	const { sessionId, project, cwd } = captureAddress(data);
	const transcriptPrompts = await extractTranscriptPrompts(data);
	if (transcriptPrompts.length > 0) {
		const timestamp = (/* @__PURE__ */ new Date()).toISOString();
		await Promise.allSettled(transcriptPrompts.map(({ prompt, promptId, fullText, proof, timestamp: at }, index) => captureObservation(withEventId({
			hookType: "prompt_submit",
			sessionId,
			project,
			cwd,
			timestamp: at ?? timestamp,
			data: {
				prompt,
				backfill: true,
				...promptId ? { prompt_id: promptId } : {},
				...proof ? {
					prompt_truncated: true,
					prompt_proof: proof
				} : {}
			}
		}, promptId ? {
			prompt_id: promptId,
			prompt: fullText
		} : {}, {
			source: "transcript",
			transcript: data.transcript_path,
			index,
			prompt
		}, { stable: true }), 3e3)));
	}
	if (transportBlocked()) {
		setTimeout(() => process.exit(0), 1500).unref();
		return;
	}
	fetch(`${REST_URL}/agentmemory/session/end`, {
		redirect: "error",
		method: "POST",
		headers: authHeaders(),
		body: JSON.stringify({
			sessionId,
			project,
			agentId: hookAgentId(),
			final: true
		}),
		signal: AbortSignal.timeout(3e4)
	}).catch(() => {});
	if (process.env["CLAUDE_MEMORY_BRIDGE"] === "true") fetch(`${REST_URL}/agentmemory/claude-bridge/sync`, {
		redirect: "error",
		method: "POST",
		headers: authHeaders(),
		signal: AbortSignal.timeout(3e4)
	}).catch(() => {});
	setTimeout(() => process.exit(0), 1500).unref();
});
//#endregion
export {};

//# sourceMappingURL=session-end.mjs.map