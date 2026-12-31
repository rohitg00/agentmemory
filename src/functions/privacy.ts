import type { IIIClient } from "iii-sdk";

const PRIVATE_TAG_TOKEN_RE = /<private(?=\s|>)|<\/private\s*>/gi;

function quoteBefore(input: string, open: number): number {
  while (open && /\s/.test(input[open - 1]!)) open--;
  const quote = input[open - 1];
  return quote === '"' || quote === "'" || quote === '`' ? open - 1 : -1;
}

type PrivateTag = {
  at: number;
  end: number;
  kind: "open" | "fragment" | "close" | "boundary";
  valueEnd?: number;
  comparison?: boolean;
  bareOperator?: boolean;
  spare?: number;
};

// Check the token before a quoted operand, even when a long run of
// whitespace separates it from an operator or a return statement.
function expectsOperand(input: string, left: number): boolean {
  if (left < 0) return false;
  while (left && /\s/.test(input[left - 1]!)) left--;
  const lead = input.slice(Math.max(0, left - 16), left);
  return /(?:\b(?:compare|if|when|unless|while|assert|return|throw|yield|case|await)|=>|&&|\|\||\?\?|[=(\[])$/i.test(lead);
}

// A string operand can contain text before the tag example. Stop at
// markup or a line break so repeated prefixes never rescan one another.
function openerQuote(input: string, at: number): number {
  const adjacent = quoteBefore(input, at);
  if (adjacent >= 0) return adjacent;
  for (let i = at - 1; i >= 0; i--) {
    const c = input[i];
    if (c === "<" || c === ">" || c === "\n" || c === "\r") break;
    if (c === '"' || c === "'" || c === "`") return expectsOperand(input, i) ? i : -1;
  }
  return -1;
}

function quotedEnd(input: string, start: number): number {
  let end = start + 1;
  while (end < input.length && input[end] !== input[start]) {
    end += input[end] === "\\" ? 2 : 1;
  }
  return end;
}

function directoryEnd(input: string, name: number, start: number, end: number): number {
  // A drive or UNC prefix in free text cannot override backslash escaping.
  if (!/^path\s*=/i.test(input.slice(name, start)) ||
      !/^(?:[a-z]:\\|\\\\)/i.test(input.slice(start + 1, start + 4))) return -1;
  const literal = input.indexOf(input[start]!, start + 1);
  if (literal < 0 || literal === end || input[literal - 1] !== "\\" ||
      /[<>\r\n]/.test(input.slice(start + 1, literal))) return -1;
  return literal;
}

function assignmentEnd(input: string, at: number): number {
  const assignment = /[^\s"'<>/=]+\s*=\s*/y;
  assignment.lastIndex = at;
  return assignment.test(input) ? assignment.lastIndex : -1;
}

function wordEnd(input: string, at: number): number {
  while (at < input.length && !/[\s<>]/.test(input[at]!)) at++;
  return at;
}

// Stop at the competing quote. Scanning past it for every directory
// would repeatedly read the same suffix of a long attribute list.
function openerEnd(input: string, at: number, limit = input.length): number {
  while (at < limit) {
    if (/\s/.test(input[at]!)) { at++; continue; }
    if (input[at] === ">") return at;
    if (input[at] === "<") {
      if (/^<\/?private(?=\s|>)/i.test(input.slice(at, at + 10))) return -1;
      at++;
      continue;
    }
    const name = at;
    const value = assignmentEnd(input, at);
    if (value >= 0) {
      at = value;
      if (at >= limit) break;
      if (input[at] === '"' || input[at] === "'") {
        const end = quotedEnd(input, at);
        const literal = directoryEnd(input, name, at, end);
        at = (literal >= 0 ? literal : end) + 1;
        continue;
      }
    }
    at = wordEnd(input, at);
  }
  return limit < input.length ? limit : -1;
}

function attributeEnd(input: string, name: number, start: number): { end: number; publicEnd?: number } {
  const end = quotedEnd(input, start);
  const literal = directoryEnd(input, name, start, end);
  if (literal < 0) return { end };
  const pathClose = openerEnd(input, literal + 1, Math.min(end, input.length));
  if (pathClose < 0) return { end };
  if (pathClose === end) return { end: literal };
  // An empty block is indistinguishable from a closing example in a
  // clipped attribute. Require body text before accepting the path reading.
  const empty = /\s*<\/private\s*>/iy;
  empty.lastIndex = pathClose + 1;
  if (empty.test(input)) return { end };
  const escapedClose = openerEnd(input, end + 1);
  // A nested opener can interrupt the scan. Keep the path boundary
  // tentative so a later structural close still protects the outer block.
  if (escapedClose < 0) return { end: literal, publicEnd: end };
  // A redirect can look like the end of an escaped attribute.
  if (/[\s>]/.test(input[end - 1]!) && /<\/private\s*>/i.test(input.slice(pathClose + 1, end))) {
    const publicEnd = quotedEnd(input, end);
    const separated = escapedClose < publicEnd
      ? /\s/.test(input[escapedClose - 1]!)
      : /\s/.test(input[publicEnd + 1] ?? "");
    if (publicEnd < input.length && separated) return { end: literal, publicEnd };
  }
  return { end };
}

function privateOpener(input: string, at: number, start: number, lastEnd: number): PrivateTag | undefined {
  if (input[start] === ">") return { at, end: start + 1, kind: "open" };
  const left = openerQuote(input, at);
  const outer = input[left];
  const expression = expectsOperand(input, left);
  let quotedValue = false;
  let publicEnd: number | undefined;
  let fragment = false;
  let comparison = false;
  let afterQuote = false;
  let simpleOperand = false;
  let clause = false;
  for (let i = start; i < input.length;) {
    if (input[i] === ">") {
      // Never use the first token of a possible private body as evidence
      // of a comparison. For a bare operator, require expression syntax
      // to the left of the quoted operand.
      if (fragment && (!afterQuote || simpleOperand)) comparison ||= expression;
      return { at, end: i + 1, kind: fragment ? "fragment" : "open", comparison, bareOperator: fragment && !afterQuote, valueEnd: publicEnd };
    }
    if (input[i] === "<") {
      if (fragment || i > lastEnd) break;
      // Malformed unquoted values like x<y must not cancel protection.
      // Leave a nested opener for the outer scanner to count separately.
      if (/^<private(?=\s|>)/i.test(input.slice(i, i + 9))) return { at, end: i, kind: "open" };
      i++;
      continue;
    }
    if (/\s/.test(input[i]!)) { i++; continue; }
    if (fragment) comparison ||= clause;
    const value = assignmentEnd(input, i);
    if (value >= 0) {
      if (fragment) {
        simpleOperand = false;
        afterQuote = true;
      }
      const name = i;
      i = value;
      const quote = input[i];
      if (quote === '"' || quote === "'") {
        const { end, publicEnd: candidate } = attributeEnd(input, name, i);
        publicEnd ??= candidate;
        if (end >= input.length) return fragment ? undefined : { at, end: input.length, kind: "open" };
        // A new quoted example starts its own scan. Do not consume every
        // later assignment again for each preceding quoted prefix.
        if (fragment && /<private(?=\s|>)/i.test(input.slice(i + 1, end))) return;
        quotedValue = true;
        i = end + 1;
        continue;
      }
    }
    // Bare labels and unquoted values are whole tokens, including
    // apostrophes and punctuation. An outer quote ending a token may
    // delimit an example. Later assignments in prose cannot undo it.
    const word = i;
    i = wordEnd(input, i);
    if (fragment && value < 0) {
      // A quoted example can be followed by a condition or expression.
      // Treat ordinary flag attributes alike regardless of how the
      // preceding value ends. Padding alone never proves a comparison.
      const name = input.slice(word, i);
      simpleOperand = !afterQuote && /^(?:[\p{L}_]|[+-]?\d+)$/u.test(name);
      afterQuote = true;
      clause = /^(?:if|when|then|where|while|unless|until|given|and|or|assert)$/i.test(name);
      comparison ||= /[.()[\]+:*?!\\/]/u.test(name);
    }
    if (outer && (input[i] !== ">" || expression)) {
      // A comma, period or closing bracket can follow a quoted snippet.
      // An embedded apostrophe in a label like don't-copy stays data.
      const token = input.slice(word, i);
      const quote = token.lastIndexOf(outer);
      if (quote >= 0 && /^[\p{P}]*$/u.test(token.slice(quote + 1))) {
        fragment = true;
        comparison ||= quote < token.length - 1;
      }
    }
  }
  return quotedValue && !fragment ? { at, end: input.length, kind: "open" } : undefined;
}

function unmatchedQuote(input: string, from: number, end: number, quote: string): number {
  let start = -1;
  for (let i = from; i < end; i++) {
    if (input[i] === "\\") {
      if (++i === end) return -1;
    } else if (input[i] === quote) {
      const afterWord = i > from && /[\p{L}\p{N}]/u.test(input[i - 1]!);
      if (afterWord && (start < 0 || (quote === "'" && /[\p{L}\p{N}]/u.test(input[i + 1] ?? "")))) continue;
      start = start < 0 ? i : -1;
    }
  }
  // A leading apostrophe in shortened years and contractions is not
  // the start of an example. Keep an adjacent quoted tag ambiguous.
  if (start >= 0 && quote === "'" && input[end] !== quote && !/\s/.test(input[end - 1]!) &&
      /^(?:\d{2}s?|tis|twas|twill|em|cause|round)\b/i.test(input.slice(start + 1, start + 8))) return -1;
  return start;
}

// Return the next value's delimiter, Infinity for a clipped value, and
// undefined for quoted examples such as print("</private>").
function adjacentValueEnd(input: string, from: number, left: number, right: number, opener?: PrivateTag): number | undefined {
  const quote = input[left]!;
  const start = unmatchedQuote(input, from, left, quote);
  if (start < from || (start > from && !/[\s=:]/.test(input[start - 1]!))) return;
  // After whitespace the left quote may introduce a literal closing
  // example. Keep the block private until a distinct close arrives.
  const wrapped = opener && input[quoteBefore(input, opener.at)] === quote;
  if ((start > from || wrapped) && /\s/.test(input[left - 1]!)) return;
  // An outer quotation can end here after a quoted phrase in the private
  // body. Preserve a later structural close in preference to this boundary.
  if ((opener?.kind === "open" || opener?.comparison) &&
      wrapped && start + 1 < left &&
      !/[\p{L}\p{N}_]/u.test(input[right + 1] ?? "")) return right;
  // Stop at the next unescaped delimiter, including the right quote
  // of any later candidate using this delimiter.
  let markup = false;
  for (let i = right + 1; i < input.length; i++) {
    if (input[i] === "\\") i++;
    else if (input[i] === "<") markup = /[a-z]/i.test(input[i + 1] ?? "");
    else if (input[i] === ">") markup = false;
    else if (input[i] === quote) {
      // A quote starting an HTML attribute belongs to the public value.
      if (/[\p{L}\p{N}_]/u.test(input[i + 1] ?? "") &&
          !(markup && input.slice(right + 1, i).trimEnd().endsWith("="))) return;
      return i;
    }
  }
  // A whole quoted private value can precede a clipped public string.
  if (start === from && !/\s/.test(input[left - 1]!) && /[\p{L}\p{N}_]/u.test(input[right + 1] ?? "")) return Infinity;
  return undefined;
}

function privateTags(input: string, legacy: boolean) {
  const tokens = new RegExp(PRIVATE_TAG_TOKEN_RE.source, PRIVATE_TAG_TOKEN_RE.flags);
  const tags: PrivateTag[] = [];
  const lastEnd = input.lastIndexOf(">");
  let from = 0;
  for (let m = tokens.exec(input); m; m = tokens.exec(input)) {
    const at = m.index;
    if (!m[0].startsWith("</")) {
      if (legacy) {
        const end = input.indexOf(">", tokens.lastIndex);
        if (end === -1) break;
        tags.push({ at, end: end + 1, kind: "open" });
        tokens.lastIndex = end + 1;
      } else {
        const tag = privateOpener(input, at, tokens.lastIndex, lastEnd);
        if (!tag) continue;
        tags.push(tag);
        tokens.lastIndex = tag.end;
      }
    } else {
      const end = tokens.lastIndex;
      const left = legacy ? -1 : quoteBefore(input, at);
      let right = end;
      while (right < input.length && /\s/.test(input[right]!)) right++;
      const opener = tags.at(-1);
      const quote = input[right];
      if (left >= from && input[left] === quote) {
        const valueEnd = adjacentValueEnd(input, from, left, right, opener);
        if (valueEnd !== undefined) {
          tags.push({ at, end, kind: "boundary", valueEnd });
        }
        tokens.lastIndex = right + 1;
      } else if (!legacy && (quote === '"' || quote === "'" || quote === "`") &&
          opener?.kind === "open" && unmatchedQuote(input, from, at, quote) >= 0) {
        // A stray quote inside a private block can precede a complete
        // public quotation. A later structural close still takes priority.
        if (quoteBefore(input, opener.at) < 0 && /\S/.test(input[right + 1] ?? "")) {
          const valueEnd = quotedEnd(input, right);
          if (valueEnd < input.length) tags.push({ at, end, kind: "boundary", valueEnd });
        }
        tokens.lastIndex = right + 1;
      } else if (opener?.kind === "open" && opener.valueEnd !== undefined) {
        tags.push({ at, end, kind: "boundary", valueEnd: opener.valueEnd });
      } else {
        tags.push({ at, end, kind: "close" });
      }
    }
    from = tokens.lastIndex;
  }
  // Reserve structural closes for active blocks. A later quoted fragment
  // may claim a close ahead of a boundary only if the public value ends
  // before that fragment and the latter has its own closing delimiter.
  const operand = /\s*(?:[+-]?\d|=|[\p{L}_](?![\p{L}\p{N}_]))/uy;
  let possible = 0;
  let definite = 0;
  let nextFragment = Infinity;
  let independent = 0;
  let tentative: PrivateTag | undefined;
  for (let i = tags.length - 1; i >= 0; i--) {
    const tag = tags[i]!;
    if (tag.kind !== "fragment") tentative = undefined;
    if (tag.kind === "close" || tag.kind === "boundary") {
      if (tag.kind === "boundary") {
        tag.spare = tag.valueEnd! < nextFragment ? independent : definite;
      } else {
        definite++;
        independent++;
      }
      // A boundary with a spare real close is an alternative, not a
      // second match for an earlier example.
      if (!tag.spare) possible++;
    } else {
      // Allocate each available close once. A fragment followed by
      // ordinary words holds a tentative match only until a stronger
      // opener needs it. Never take an active block's sole close.
      if (tag.kind === "fragment") {
        if (!possible && tentative && !tag.comparison) {
          tentative.spare = 0;
          possible++;
        }
        // A plausible opener without a structural close still protects
        // its body. Quoted closing examples cannot prove it complete.
        tag.spare = tag.comparison ? possible : Math.max(1, possible);
        nextFragment = quoteBefore(input, tag.at);
        if (possible) tentative = tag.comparison ? tag : undefined;
      } else {
        definite = Math.max(0, definite - 1);
      }
      // A possible comparison inside an active block can only extend
      // that block's protection. Never let its RHS unmask an opener.
      operand.lastIndex = tag.end;
      if (!tag.comparison && !(tag.bareOperator && operand.test(input))) independent = Math.max(0, independent - 1);
      possible = Math.max(0, possible - 1);
    }
  }
  return tags;
}

function redactPrivateBlocks(input: string, legacy = false): string {
  if (!input.includes("<")) return input;
  let out = "";
  let cursor = 0;
  let depth = 0;
  for (const tag of privateTags(input, legacy)) {
    if (tag.kind === "open" || tag.kind === "fragment") {
      if (tag.kind === "fragment" && tag.spare! <= depth) continue;
      if (depth++ === 0) out += input.slice(cursor, tag.at);
    } else if (depth) {
      if (tag.kind === "boundary" && tag.spare! >= depth) continue;
      if (--depth === 0) {
        out += "[REDACTED]";
        cursor = tag.end;
      }
    }
  }
  return depth ? out + "[REDACTED]" : out + input.slice(cursor);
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
  return redactSecrets(redactPrivateBlocks(input), "import");
}

// Character equivalence only. Callers comparing historical spellings
// must not run the current private-tag parser over them a second time.
export function normalizePromptCharacters(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").normalize("NFC");
}

function normalizeImportText(text: string): string {
  // Control characters can delimit private tag attributes. Redact before
  // removing them and scan again afterwards for newly joined tags.
  return redactPrivateBlocks(normalizePromptCharacters(redactPrivateBlocks(text)));
}

export function scrubImportText(text: string): string {
  return redactSecrets(normalizeImportText(text), "import");
}

// The hook, receiver, legacy comparison and transcript must derive the
// same address. General imports retain the stricter credential rule.
export function scrubCodexPrompt(text: string): string {
  return redactSecrets(normalizeImportText(text), "codex");
}

// A clipped legacy source can end inside a credential name. Give the
// receiver a kind per mask: qualified (q), bare (b), already scrubbed
// (s), or a literal or unverified placeholder (?). An optional delimiter indicates
// where a partially masked legacy value ends. No field names or values.
export function scrubHookPrompt(text: string): { prompt: string; maskKinds?: string } {
  // Hints may guide legacy comparisons, but must never affect the text
  // used for identity or expose a suffix hidden by a later redaction pass.
  const normalized = normalizeImportText(text);
  const prompt = redactSecrets(normalized, "codex");
  if (!prompt.includes("[REDACTED_SECRET]")) return { prompt };
  const tagged = redactSecrets(normalized, "codex", true);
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
  return redactPass(input, "legacy", false);
}

function redactSecrets(input: string, mode: "import" | "codex", classify = false): string {
  // Masking one value can expose a word boundary for the next. The hook,
  // worker and importer must agree even when the hook already scrubbed it.
  let text = input;
  for (let pass = 0; pass < 4; pass++) {
    const clean = redactPass(text, mode, classify);
    if (clean === text) return clean;
    // Removing a credential can change the expression before a quoted tag.
    text = redactPrivateBlocks(clean);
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
  // A bare field with a mask inside its value still has a visible label.
  // Only mark a legacy remainder when v1 swallowed the label itself.
  if (!qualified && at > 0) return kind;
  // Use neutral tags until all passes finish. A literal quote in a hint
  // would prematurely terminate a surrounding credential on the next pass.
  const quote = /[:=][ \t]*(["'])/.exec(field)?.[1];
  return kind + (quote === '"' ? "1" : quote === "'" ? "2" : "~");
}

// Only a complete, unqualified TypeScript annotation on the literal
// identifier token. Quoted values, assignments and longer values stay masked.
const TOKEN_ANNOTATION = /^token[ \t]*:[ \t]*((?:(?:Promise|Array|ReadonlyArray|Readonly|Set|Iterable)<)*)(?:number|boolean|string|bigint|symbol|object|unknown|never|void|any)((?:\[\]|>)*)[)}\]]*`?\.?$/;

export function isTokenAnnotation(field: string): boolean {
  const match = TOKEN_ANNOTATION.exec(field);
  if (!match) return false;
  // Accept only balanced wrappers around a primitive, never an arbitrary value.
  const [, wrappers, suffix] = match;
  return wrappers.split("<").length === suffix.split(">").length;
}

function redactPass(input: string, mode: "legacy" | "import" | "codex", classify: boolean): string {
  const standard = classify ? "[REDACTED_SECRET\0s]" : "[REDACTED_SECRET]";
  let result = input.replace(PRIVATE_KEY_BLOCK_RE, standard);
  result = result.replace(URL_CREDENTIALS_RE, standard + "@");
  result = result.replace(JSON_CREDENTIAL_RE, "$1" + standard + '"');
  if (mode !== "legacy") {
    // A preview can stop at the escape itself. Consume that last slash
    // inside the quoted field instead of falling back to one bare word.
    result = result.replace(
      /\b([\w-]{1,64}[_-])?(?:password|passwd|api[_-]?key|token|secret|credential|auth(?:orization)?)[ \t]*[:=][ \t]*(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|(?:Bearer|Basic)\s+[^\s,;]+|[^\s,;]+)/gi,
      (field: string, qualifier: string | undefined) => {
        if (mode === "codex" && isTokenAnnotation(field)) return field;
        return classify ? "[REDACTED_SECRET\0" + maskHint(field, !!qualifier) + "]" : "[REDACTED_SECRET]";
      },
    ).replace(/\b(?:Bearer|Basic)\s+[a-z0-9._~+\/=-]{8,}/gi, classify ? "[REDACTED_SECRET\0b]" : "[REDACTED_SECRET]");
  }
  for (const source of SECRET_PATTERN_SOURCES) {
    // A match here escaped the complete assignment matcher above. V1
    // can cover only a prefix, so never attest it as a complete token.
    result = result.replace(source, classify && source === LEGACY_ASSIGNMENT ? "[REDACTED_SECRET]" : standard);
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
