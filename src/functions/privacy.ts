import type { IIIClient } from "iii-sdk";

const PRIVATE_TAG_TOKEN_RE = /<private(?=\s|>)|<\/private\s*>/gi;

function quoteBefore(input: string, open: number): number {
  while (open && /\s/.test(input[open - 1]!)) open--;
  const quote = input[open - 1];
  return quote === '"' || quote === "'" || quote === '`' ? open - 1 : -1;
}

// Only look as far as the next private token. Consecutive ambiguous tags
// never need to rescan the rest of the prompt.
function closerFollows(input: string, start: number): boolean {
  const next = new RegExp(PRIVATE_TAG_TOKEN_RE.source, PRIVATE_TAG_TOKEN_RE.flags);
  next.lastIndex = start;
  return next.exec(input)?.[0].startsWith("</") === true;
}

function privateContentStart(input: string, open: number, start: number): number {
  const attribute = /[^\s"'<>/=]+\s*=\s*(["']|[^\s<>]+)/y;
  const outer = input[quoteBefore(input, open)];
  let quotedValue = false;
  let fragment = false;
  for (let i = start; i < input.length; i++) {
    if (input[i] === ">") return fragment && !closerFollows(input, i + 1) ? -1 : i + 1;
    if (input[i] === "<") break;
    if (input[i] === outer) return -1;
    if (!/\s/.test(input[i]!)) continue;
    attribute.lastIndex = i + 1;
    const value = attribute.exec(input)?.[1];
    if (!value) continue;
    fragment = false;
    if (value !== '"' && value !== "'") {
      // Consume an entire unquoted value, punctuation included. A quote
      // at its end followed by whitespace may instead delimit a snippet
      // like '"<private a=b" when x > y'. Another attribute disambiguates it.
      fragment = !!outer && value.endsWith(outer) && /\s/.test(input[attribute.lastIndex] ?? "");
      i = attribute.lastIndex - 1;
      continue;
    }
    // Jump past the whole value so its delimiters cannot close the block.
    i = input.indexOf(value, attribute.lastIndex);
    if (i === -1) return input.length;
    quotedValue = true;
  }
  // A truncated attribute may contain private text. Keep bare prefixes literal.
  return quotedValue && !fragment ? input.length : -1;
}

// A quote-wrapped closing example is private by default. An actual
// boundary needs a quoted private value, not just an unmatched quote
// somewhere earlier in the text.
function quotedCloseEnd(input: string, from: number, open: number, end: number, depth: number): number {
  const left = quoteBefore(input, open);
  if (left < from) return -1;
  const quote = input[left]!;
  while (end < input.length && /\s/.test(input[end]!)) end++;
  if (input[end] !== quote) return -1;
  // A standalone token, including print("</private>"), cannot end a block.
  if (!/[\p{L}\p{N}_]/u.test((input[left - 1] ?? "") + (input[end + 1] ?? ""))) return end + 1;
  if (depth === 1 && closerFollows(input, end + 1)) return end + 1;
  let start = -1;
  for (let i = from; i < left; i++) {
    if (input[i] === "\\") i++;
    else if (input[i] === quote) start = i;
  }
  if (start < from || (start > from && !/[\s=:]/.test(input[start - 1]!))) return end + 1;
  if (start === from) return -1;
  for (let i = end + 1; i < input.length && input[i] !== "<"; i++) {
    if (input[i] === "\\") i++;
    else if (input[i] === quote) return /[\p{L}\p{N}_]/u.test(input[i + 1] ?? "") ? end + 1 : -1;
  }
  return end + 1;
}

function redactPrivateBlocks(input: string, legacy = false): string {
  const tokens = new RegExp(PRIVATE_TAG_TOKEN_RE.source, PRIVATE_TAG_TOKEN_RE.flags);
  let out = "";
  let cursor = 0;
  let depth = 0;
  let contentStart = 0;
  for (let match = tokens.exec(input); match; match = tokens.exec(input)) {
    const closing = match[0].startsWith("</");
    // A quoted closing example cannot end an enclosing private block.
    if (closing && depth && !legacy) {
      const end = quotedCloseEnd(input, contentStart, match.index, tokens.lastIndex, depth);
      if (end !== -1) {
        contentStart = end;
        tokens.lastIndex = end;
        continue;
      }
    }
    // Scan each attribute list once, even for many unterminated prefixes.
    if (!closing) {
      if (legacy) {
        const end = input.indexOf(">", tokens.lastIndex);
        if (end === -1) break;
        tokens.lastIndex = end + 1;
      } else {
        const start = privateContentStart(input, match.index, tokens.lastIndex);
        if (start === -1) continue;
        tokens.lastIndex = start;
      }
    }
    contentStart = tokens.lastIndex;
    if (depth === 0) {
      if (closing) continue;
      out += input.slice(cursor, match.index);
      depth = 1;
    } else if (closing) {
      depth -= 1;
      if (depth === 0) {
        out += "[REDACTED]";
        cursor = match.index + match[0].length;
      }
    } else {
      depth += 1;
    }
  }
  if (depth > 0) return `${out}[REDACTED]`;
  return out + input.slice(cursor);
}

const JSON_CREDENTIAL_RE =
  /("(?:api[_-]?key|(?:access|refresh|auth)[_-]?token|client[_-]?secret|private[_-]?key|secret|token|password|credential|auth(?:orization)?)"\s*:\s*")(?:[^"\\]|\\.)*"/gi;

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
  /dop_v1_[A-Za-z0-9]{64}/g,
];

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;

// Match the scheme backwards from :// so a hyphenated word is scanned only once.
const URL_CREDENTIALS_RE =
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:"'<>]*:[^\s/?#@"'<>]+@/gi;

export function stripPrivateData(input: string): string {
  return stripSecrets(redactPrivateBlocks(input));
}

// Comparison only. A v1 hook and its spool each stopped at the first
// '>', even inside a quoted attribute. Never deliver this spelling.
export function legacyPrivateSpelling(input: string): string {
  const hook = stripSecrets(redactPrivateBlocks(input, true));
  return stripSecrets(redactPrivateBlocks(hook, true));
}

export function stripImportData(input: string): string {
  return redactSecrets(redactPrivateBlocks(input), true);
}

// Character equivalence only. Callers comparing historical spellings
// must not run the current private-tag parser over them a second time.
export function normalizePromptCharacters(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").normalize("NFC");
}

function normalizeImportText(text: string): string {
  // Control characters can delimit private tag attributes. Redact before
  // removing them and scan again afterwards for newly joined tags.
  return normalizePromptCharacters(redactPrivateBlocks(text));
}

export function scrubImportText(text: string): string {
  return stripImportData(normalizeImportText(text));
}

// A clipped legacy source can end inside a credential name. Give the
// receiver a kind per mask: qualified (q), bare (b), already scrubbed
// (s), or a literal or unverified placeholder (?). An optional delimiter indicates
// where a partially masked legacy value ends. No field names or values.
export function scrubHookPrompt(text: string): { prompt: string; maskKinds?: string } {
  // Hints may guide legacy comparisons, but must never affect the text
  // used for identity or expose a suffix hidden by a later redaction pass.
  const prompt = scrubImportText(text);
  if (!prompt.includes("[REDACTED_SECRET]")) return { prompt };
  const tagged = redactSecrets(redactPrivateBlocks(normalizeImportText(text)), true, true);
  if (tagged.replace(/\0[qbs][12~]?/g, "") !== prompt) return { prompt };
  let maskKinds = "";
  for (const marker of tagged.matchAll(/\[REDACTED_SECRET(?:\0([qbs][12~]?))?\]/g)) {
    // Even the shortest field takes more than four bytes in a 16 KiB preview.
    if (maskKinds.length >= 4095) break;
    maskKinds += marker[1]?.replace("1", '"').replace("2", "'") ?? "?";
  }
  return maskKinds ? { prompt, maskKinds } : { prompt };
}

export function stripSecrets(input: string): string {
  return redactSecrets(input, false);
}

function redactSecrets(input: string, importing: boolean, classify = false): string {
  if (!importing) return redactPass(input, false, false);
  // Masking one value can expose a word boundary for the next. The hook,
  // worker and importer must agree even when the hook already scrubbed it.
  let text = input;
  for (let pass = 0; pass < 4; pass++) {
    const clean = redactPass(text, importing, classify);
    if (clean === text) return clean;
    text = clean;
  }
  // Never return a partially scrubbed or unstable value.
  return "[REDACTED_SECRET]";
}

// The legacy scrubber sometimes consumed only the alphanumeric prefix
// of a value. Distinguish a quoted remainder from an unquoted one.
function maskHint(field: string, qualified: boolean): string {
  const kind = qualified ? "q" : "b";
  if (field.length < 20) return kind;
  const previous = stripSecrets(field);
  const marker = "[REDACTED_SECRET]";
  const at = previous.indexOf(marker);
  if (at < 0 || at + marker.length === previous.length) return kind;
  // Use neutral tags until all passes finish. A literal quote in a hint
  // would prematurely terminate a surrounding credential on the next pass.
  const quote = /[:=][ \t]*(["'])/.exec(field)?.[1];
  return kind + (quote === '"' ? "1" : quote === "'" ? "2" : "~");
}

function redactPass(input: string, importing: boolean, classify: boolean): string {
  const standard = classify ? "[REDACTED_SECRET\0s]" : "[REDACTED_SECRET]";
  let result = input.replace(new RegExp(PRIVATE_KEY_BLOCK_RE.source, PRIVATE_KEY_BLOCK_RE.flags), standard);
  result = result.replace(new RegExp(URL_CREDENTIALS_RE.source, URL_CREDENTIALS_RE.flags), standard + "@");
  result = result.replace(JSON_CREDENTIAL_RE, "$1" + standard + '"');
  if (importing) {
    // Match the complete value before the general token patterns can mask just its prefix.
    result = result.replace(
      /\b([\w-]{1,64}[_-])?(?:password|passwd|api[_-]?key|token|secret|credential|auth(?:orization)?)[ \t]*[:=][ \t]*(?:"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|(?:Bearer|Basic)\s+[^\s,;]+|[^\s,;]+)/gi,
      (field: string, qualifier: string | undefined) => classify
        ? "[REDACTED_SECRET\0" + maskHint(field, !!qualifier) + "]" : "[REDACTED_SECRET]",
    ).replace(/\b(?:Bearer|Basic)\s+[a-z0-9._~+\/=-]{8,}/gi, classify ? "[REDACTED_SECRET\0b]" : "[REDACTED_SECRET]");
  }
  for (const source of SECRET_PATTERN_SOURCES) {
    const pattern = new RegExp(source.source, source.flags);
    // A match here escaped the complete assignment matcher above. V1
    // can cover only a prefix, so never attest it as a complete token.
    result = result.replace(pattern, classify && source === LEGACY_ASSIGNMENT ? "[REDACTED_SECRET]" : standard);
  }
  return result;
}

export function scrubRecord<T>(
  value: T,
  options: { scrubKeys?: boolean; strip?: (input: string) => string } = {},
): T {
  const strip = options.strip ?? stripPrivateData;
  if (typeof value === "string") return strip(value) as T;
  if (Array.isArray(value)) return value.map((item) => scrubRecord(item, options)) as T;
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const entries = Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      options.scrubKeys ? strip(key) : key,
      item,
    ] as const);
    const reserved = new Set(entries.map(([key]) => key));
    const used = new Set<string>();
    return Object.fromEntries(
      entries.map(([key, item]) => {
        let unique = key;
        if (used.has(unique)) {
          let suffix = 2;
          do { unique = `${key}_${suffix++}`; } while (reserved.has(unique) || used.has(unique));
        }
        used.add(unique);
        return [unique, scrubRecord(item, options)];
      }),
    ) as T;
  }
  return value;
}

export const SCRUBBED_WRITE_FUNCTIONS: ReadonlySet<string> = new Set([
  "mem::remember",
  "mem::evolve",
  "mem::slot-create",
  "mem::slot-append",
  "mem::slot-replace",
  "mem::lesson-save",
  "mem::action-create",
  "mem::action-update",
  "mem::sketch-create",
  "mem::sketch-add",
  "mem::import",
  "mem::mesh-receive",
  "mem::team-share",
  "mem::signal-send",
  "mem::routine-create",
  "mem::checkpoint-create",
  "mem::checkpoint-resolve",
  "mem::sentinel-create",
  "mem::sentinel-trigger",
  "mem::core-add",
  "mem::facet-tag",
]);

type RegisterFunction = (id: string, handler: unknown, ...rest: unknown[]) => unknown;

export function withWriteScrubbing<T extends object>(sdk: T): T {
  return new Proxy(sdk, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop !== "registerFunction") return value.bind(target);
      const register = value as RegisterFunction;
      return (id: string, handler: unknown, ...rest: unknown[]) => {
        if (!SCRUBBED_WRITE_FUNCTIONS.has(id) || typeof handler !== "function") {
          return register.call(target, id, handler, ...rest);
        }
        const original = handler as (data: unknown, ...args: unknown[]) => unknown;
        const scrubbed = (data: unknown, ...args: unknown[]) => original(scrubRecord(data), ...args);
        return register.call(target, id, scrubbed, ...rest);
      };
    },
  });
}

export function registerPrivacyFunction(sdk: IIIClient): void {
  sdk.registerFunction("mem::privacy", 
    async (data: { input?: unknown } | undefined) => {
      if (!data || typeof data.input !== "string") {
        return { output: "", error: "invalid input: expected string field 'input'" };
      }
      return { output: stripPrivateData(data.input) };
    },
  );
}
