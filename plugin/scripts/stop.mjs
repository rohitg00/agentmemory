#!/usr/bin/env node
import { REST_URL, authHeaders, captureObservation, codexHookEnabled, codexHost, hookAgentId, internalCodexHost, legacyTurnSlot, runCaptureHook, stripPrivateData, transportBlocked, turnContext, withEventId } from "./_capture.mjs";
//#region src/hooks/stop.ts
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
runCaptureHook(async (data) => {
	const { enabled, sessionId, cwd, project, folder, bound, original } = turnContext(data, "stop");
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
			sessionId: original !== original.trim() ? original : sessionId,
			project: bound ? folder : project,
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
			eventId: legacyTurnSlot(bound.eventId, body) ?? bound.eventId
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
});
//#endregion
export {};

//# sourceMappingURL=stop.mjs.map