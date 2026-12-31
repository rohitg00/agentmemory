#!/usr/bin/env node
import { text } from "node:stream/consumers";
import { execSync, spawn } from "node:child_process";
import { createReadStream, opendirSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { REST_URL, authHeaders, captureObservation, isDrainChild, runDrainChild, transportBlocked, withEventId } from "./_capture.mjs";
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
function stripPrivateData(input) {
	return stripSecrets(redactPrivateBlocks(input));
}
function stripSecrets(input) {
	return redactPass(input, "legacy", false);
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
//#region src/hooks/_capture-filter.ts
function cut(value, max) {
	if (value.length <= max) return value;
	const end = /[\uD800-\uDBFF]/.test(value[max - 1] ?? "") ? max - 1 : max;
	return value.slice(0, end);
}
function truncateText(value, max) {
	if (value.length <= max) return value;
	return cut(stripPrivateData(value), max);
}
//#endregion
//#region src/utils/utf16.ts
const HAS_LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function hasLoneSurrogate(text) {
	return HAS_LONE_SURROGATE_RE.test(text);
}
function safeAgentId(agentId) {
	if (!hasLoneSurrogate(agentId)) return agentId;
	return `agent_utf16_${createHash("sha256").update(JSON.stringify(agentId)).digest("hex").slice(0, 16)}`;
}
function capAgentId(raw) {
	return safeAgentId(raw.trim().slice(0, 128));
}
//#endregion
//#region src/capture/event-id.ts
const BACKFILL_PROMPT_LIMIT = 8e3;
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
function digest(parts) {
	return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}
function promptText$1(host) {
	const prompt = host["prompt"] ?? host["userPrompt"];
	return typeof prompt === "string" ? prompt.replace(/\s+/g, " ").trim() : "";
}
function backfillPromptProof(scrubbedPrompt) {
	return `backfill:${digest(["session-end", promptText$1({ prompt: scrubbedPrompt })])}`;
}
//#endregion
//#region src/capture/harness-text.ts
const HARNESS_TEXT = /^(?:(?:Another Claude session sent a message(?: while you were working)?:\s*)?<(?:agent-message|teammate-message|cross-session-message)(?=[\s>])|<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|task-notification|system-reminder|ci-monitor-event|scheduled-task)(?=[\s>])|\[[A-Z -]+ - NOT USER INPUT\]|\[Request interrupted)/;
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
function hookAgentId(env = process.env) {
	const raw = hookSetting("AGENT_ID", env);
	return raw ? capAgentId(raw) : void 0;
}
//#endregion
//#region src/hooks/session-end.ts
function isSdkChildContext(payload) {
	if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
	if (!payload || typeof payload !== "object") return false;
	return payload.entrypoint === "sdk-ts";
}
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
		const scrubbed = text.length > 8e3 ? stripPrivateData(text) : text;
		return {
			prompt: truncateText(text, BACKFILL_PROMPT_LIMIT),
			promptId,
			fullText: text,
			proof: scrubbed.length > 8e3 ? backfillPromptProof(scrubbed) : void 0,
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
async function main() {
	if (isDrainChild()) return runDrainChild();
	const payload = await readHookInput();
	if (!payload) return;
	const { data, input } = payload;
	if (isSdkChildContext(data) || isCaptureDeniedHere(data)) return;
	if (data.hook_event_name === "SessionEnd" && await handOff(input)) return;
	const sessionId = data.session_id || data.sessionId || data.conversation_id || "unknown";
	const cwd = hookCwd(data) || process.cwd();
	const project = resolveProject(cwd);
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
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=session-end.mjs.map