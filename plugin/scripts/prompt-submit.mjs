#!/usr/bin/env node
import { text } from "node:stream/consumers";
import { opendirSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { execSync } from "node:child_process";
import { captureObservation, isDrainChild, runDrainChild, withEventId } from "./_capture.mjs";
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
//#endregion
//#region src/hooks/_endpoint.ts
function codexHookEnabled(name) {
	return (process.env[name] ?? readEnvFileValue(name)) === "true";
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
function privateOpener(input, at, start) {
	const left = quoteBefore(input, at);
	const outer = input[left];
	const expression = expectsOperand(input, left);
	const assignment = /[^\s"'<>/=]+\s*=\s*/y;
	let quotedValue = false;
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
				bareOperator: fragment && !afterQuote
			};
		}
		if (input[i] === "<") break;
		if (/\s/.test(input[i])) {
			i++;
			continue;
		}
		if (fragment) comparison ||= clause;
		assignment.lastIndex = i;
		const assigned = assignment.test(input);
		if (assigned) {
			if (fragment) {
				simpleOperand = false;
				afterQuote = true;
			}
			i = assignment.lastIndex;
			const quote = input[i];
			if (quote === "\"" || quote === "'") {
				const end = input.indexOf(quote, i + 1);
				if (end === -1) return fragment ? void 0 : {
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
		while (i < input.length && !/[\s<>]/.test(input[i])) i++;
		if (fragment && !assigned) {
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
function adjacentValueEnd(input, from, left, right, opener) {
	const quote = input[left];
	let start = -1;
	for (let i = from; i < left; i++) if (input[i] === "\\") {
		if (++i === left) return;
	} else if (input[i] === quote) start = i;
	if (start < from || start > from && !/[\s=:]/.test(input[start - 1])) return;
	if (opener?.kind === "open" && input[quoteBefore(input, opener.at)] === quote && start + 1 < left && !/\s/.test(input[left - 1]) && !/[\p{L}\p{N}_]/u.test(input[right + 1] ?? "")) return right;
	let markup = false;
	for (let i = right + 1; i < input.length; i++) if (input[i] === "\\") i++;
	else if (input[i] === "<") markup = /[a-z]/i.test(input[i + 1] ?? "");
	else if (input[i] === ">") markup = false;
	else if (input[i] === quote) {
		if (/[\p{L}\p{N}_]/u.test(input[i + 1] ?? "") && !(markup && input.slice(right + 1, i).trimEnd().endsWith("="))) return;
		if (start !== from && /\s/.test(input[left - 1]) && /\s/.test(input[right + 1] ?? "")) return Infinity;
		return i;
	}
	if (start === from && !/\s/.test(input[left - 1]) && /[\p{L}\p{N}_]/u.test(input[right + 1] ?? "")) return Infinity;
}
function privateTags(input, legacy) {
	const tokens = new RegExp(PRIVATE_TAG_TOKEN_RE.source, PRIVATE_TAG_TOKEN_RE.flags);
	const tags = [];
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
			const tag = privateOpener(input, at, tokens.lastIndex);
			if (!tag) continue;
			tags.push(tag);
			tokens.lastIndex = tag.end;
		}
		else {
			const end = tokens.lastIndex;
			const left = legacy ? -1 : quoteBefore(input, at);
			let right = end;
			while (right < input.length && /\s/.test(input[right])) right++;
			if (left >= from && input[left] === input[right]) {
				const valueEnd = adjacentValueEnd(input, from, left, right, tags.at(-1));
				if (valueEnd !== void 0) tags.push({
					at,
					end,
					kind: "boundary",
					valueEnd
				});
				tokens.lastIndex = right + 1;
			} else tags.push({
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
function normalizePromptCharacters(text) {
	return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").normalize("NFC");
}
function normalizeImportText(text) {
	return normalizePromptCharacters(redactPrivateBlocks(text));
}
function scrubCodexPrompt(text) {
	return redactSecrets(redactPrivateBlocks(normalizeImportText(text)), "codex");
}
function scrubHookPrompt(text) {
	const prompt = scrubCodexPrompt(text);
	if (!prompt.includes("[REDACTED_SECRET]")) return { prompt };
	const tagged = redactSecrets(redactPrivateBlocks(normalizeImportText(text)), "codex", true);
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
		text = clean.includes("<") ? redactPrivateBlocks(clean) : clean;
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
const TOKEN_ANNOTATION = /^token[ \t]*:[ \t]*(?:number|boolean|string|bigint|symbol|object|unknown|never|void|any)(?:\[\])*[)}\]]*`?\.?$/;
function isTokenAnnotation(field) {
	return TOKEN_ANNOTATION.test(field);
}
function redactPass(input, mode, classify) {
	const standard = classify ? "[REDACTED_SECRET\0s]" : "[REDACTED_SECRET]";
	let result = input.replace(new RegExp(PRIVATE_KEY_BLOCK_RE.source, PRIVATE_KEY_BLOCK_RE.flags), standard);
	result = result.replace(new RegExp(URL_CREDENTIALS_RE.source, URL_CREDENTIALS_RE.flags), standard + "@");
	result = result.replace(JSON_CREDENTIAL_RE, "$1" + standard + "\"");
	if (mode !== "legacy") result = result.replace(/\b([\w-]{1,64}[_-])?(?:password|passwd|api[_-]?key|token|secret|credential|auth(?:orization)?)[ \t]*[:=][ \t]*(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|(?:Bearer|Basic)\s+[^\s,;]+|[^\s,;]+)/gi, (field, qualifier) => {
		if (mode === "codex" && isTokenAnnotation(field)) return field;
		return classify ? "[REDACTED_SECRET\0" + maskHint(field, !!qualifier) + "]" : "[REDACTED_SECRET]";
	}).replace(/\b(?:Bearer|Basic)\s+[a-z0-9._~+\/=-]{8,}/gi, classify ? "[REDACTED_SECRET\0b]" : "[REDACTED_SECRET]");
	for (const source of SECRET_PATTERN_SOURCES) {
		const pattern = new RegExp(source.source, source.flags);
		result = result.replace(pattern, classify && source === LEGACY_ASSIGNMENT ? "[REDACTED_SECRET]" : standard);
	}
	return result;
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
//#region src/hooks/prompt-submit.ts
function isSdkChildContext(payload) {
	if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
	if (!payload || typeof payload !== "object") return false;
	return payload.entrypoint === "sdk-ts";
}
const OBSERVE_TIMEOUT_MS = 3e3;
const EXIT_CAP_MS = 3500;
async function main() {
	if (isDrainChild()) return runDrainChild();
	const payload = await readHookInput();
	if (!payload) return;
	const { data } = payload;
	if (isSdkChildContext(data) || isCaptureDeniedHere(data)) return;
	const enabled = codexHookEnabled("AGENTMEMORY_CODEX_TURNS");
	const sessionId = hookSessionId(data, enabled);
	const cwd = hookCwd(data) || process.cwd();
	const folder = resolveProject(cwd);
	const project = enabled ? folder.trim() : folder;
	const bound = enabled ? codexEvent(project, sessionId, "prompt_submit", data) : void 0;
	if (enabled && codexHost(data) && !bound) return;
	const prompt = data.prompt ?? data.userPrompt;
	const original = bound ? originalHookSessionId(data, enabled) : sessionId;
	const body = {
		hookType: "prompt_submit",
		sessionId,
		...bound && original !== original.trim() ? { legacySessionJson: JSON.stringify(original) } : {},
		project: bound ? folder : project,
		cwd,
		timestamp: (/* @__PURE__ */ new Date()).toISOString(),
		data: bound && typeof prompt === "string" ? {
			turn_id: bound.turn.turnId,
			...scrubHookPrompt(prompt)
		} : { prompt }
	};
	captureObservation(bound ? {
		...body,
		eventId: bound.eventId
	} : withEventId(body, data), OBSERVE_TIMEOUT_MS);
	setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=prompt-submit.mjs.map