// The VS Code extension of Claude Code puts the open file, the selected text and its browser instructions in front of a prompt.
const EDITOR_TAG = /^<(ide_[a-z_]+|browser_instruction)>/;
// People also type opening tags. Without a closing tag only an editor heading
// identifies a note, even after an attachment or in a folded excerpt.
const HEADING = /^\s*(?:# (?:Browser tools|Claude in Chrome browser automation)\b|Browser tools are available\.(?=\r?\n|$)|The user (?:opened (?:the )?file|selected (?:the )?lines?)\b)/;
// An excerpt has a space for a line break. Behind the tag of a note that is cut off it would look like the person's own words.
export const NOTE_START = /(<(?:ide_[a-z_]+|browser_instruction)>)\s+/g;
// "#\d" and not "#\d+", because the rest can be digits too, and a long number would then be tried at each of them.
export const ATTACHMENT = /\[(?:Image|Pasted text|File)(?: #\d|: source:)[^\][]*\]/gi;
export const WRAPPER = /<\/?(?:user_query|USER_REQUEST)>/g;
// What tools put in front of those notes.
const BEFORE_NOTES = new RegExp(`^(?:\\s|${WRAPPER.source}|${ATTACHMENT.source})*`, "i");

const REGEXP_LITERAL = /^\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[\r\n])+\/[dgimsuvy]*/;
const STRING_LITERAL = /^(["'\x60])(?:\\.|(?!\1)[^\\])*(?:\1|$)/u;
const COMMENT = /^(?:\/\*.*?(?:\*\/|$)|\/\/[^\r\n]*)/s;
const LINK = /^https?:\/\/\S+/i;
const TOKEN = /^(?:\s+|[$\p{ID_Continue}]+|=>|\+\+|--|\.\.\.|.)/u;
const PREFIX_WORD = /^(?:return|throw|case|yield|typeof|void|await|delete|new|in|instanceof|else|do)$/;
const PREFIX_OPERATOR = /^(?:=>|\.\.\.|[=(:,&|?;{\[+\-*/%^~<>])$/;
const CONTROL = /^(?:if|while|for|with|switch|catch)$/;
const BLOCK = /^(?:else|do|try|finally|catch|;)$/;
const TYPE_PARAMETERS = /(?:\s*<[^;()]+>)?\s*/;
const DECLARATION = new RegExp(/(?:^|[;{}])\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*[$\p{ID_Continue}]*/u.source + TYPE_PARAMETERS.source + "$", "u");
// A binding or a parameter list can introduce a type, e.g. "field: keyof
// Config" or "(value): value is Field". Neither colon is a prose label.
const BINDING = /\b(?:const|let|var)\s+(?:[$\p{ID_Continue}]+(?:\s*!)?|\[[^;[\]]*\]|\{[^;{}]*\})/u;
const TYPED_BINDING = new RegExp(BINDING.source + /\s*$/.source, "u");
const SELECTED_BINDING = new RegExp(/^\s*(?:export\s+)?/.source + BINDING.source + /\s*[:=]/.source, "u");
const PARAMETER_START = new RegExp(/(?:\bfunction\s*[$\p{ID_Continue}]*|=(?:\s*async)?)/u.source + TYPE_PARAMETERS.source + "$", "u");
const SELECTED_FUNCTION = new RegExp(/^\s*(?:export\s+)?function\s+[$\p{ID_Continue}]+/u.source + TYPE_PARAMETERS.source + "\\(", "u");
// Declaration heads can also put words next to each other.
const DECLARATION_WORD = /^(?:const|let|var|function|class|async|export|import|default|extends|implements|type|interface|enum|declare|as|satisfies|of)$/;
const CONDITION = /(?:^|[=(:,;{}!?&|)\[])\s*((?:(?:return|throw|case|yield|typeof|void|await|delete|new)\s+)*[$\p{ID_Continue}.]+)\s*$/u;
const TYPE_TEST = /\b(?:extends|as|satisfies|instanceof|in)\s+(?:(?:infer|keyof|readonly|typeof|unique)\s+)*[$\p{ID_Continue}.]+\s*$/u;
const IS_EXPRESSION = /^\s*[$\p{ID_Continue}.]+\s+is!?\s+\S/u;
const BRANCHES = /^\s*[^;?:\s][^;:]*:\s*[^;\s}]/;
const CALL_BRANCH = /^\s*[$\p{ID_Continue}.]+\(/u;
// A bracket can open a sentence after a statement. A bracket after an
// identifier opens an argument or index instead. Allow balanced details
// such as "(v22)" within the sentence, and exclude "??" as a boundary.
const PROSE_OPENER = /([;.!)}\]]\s+)(?:[([]\s*)+/g;
const PROSE_BOUNDARY = /(?<!\?)[\p{Sentence_Terminal};)}\]]\s+\p{L}(?:[^;{}=()[\]]|\([^()]*\)|\[[^[\]]*\])*$/u;
const QUESTION_LABEL = /^\s+\p{Lu}\p{Ll}+:\s+(\p{L}+)(?=\s+\p{L}|[.!?](?:\s|[)\]]|$))/u;
const NEXT_LABEL = /^\p{L}[\p{L}\p{M} -]*:\s/u;
const SWITCH_CLAUSE = /\b(?:case\s+[^:;]+:|switch\s*\([^;{}]*\)\s*\{)(?:[^{}]|\{[^{}]*\})*$/;

// The scanner has already hidden literals and comments. Only a colon at
// the same depth can close this conditional, not one in a nested branch,
// an argument or an object literal.
function continuesCallBranch(text: string, punctuationEnd: number): boolean {
  let groups = 0;
  let nested = 0;
  const looksLikeProse = startsWithProse(text.slice(punctuationEnd), true);
  let innerColon = -1;
  // A branch can be cut off before its colon. Only punctuation outside
  // groups, past the leading assertions and operators, can end a sentence.
  const start = /^\s*!*\s*\?{0,2}/.exec(text)![0].length;
  let sentence = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ("([{".includes(ch)) groups++;
    if (")]}".includes(ch)) {
      if (!groups) return false;
      groups--;
      continue;
    }
    if (groups) continue;
    if (ch === ";") return false;
    if (i >= start && /\p{Sentence_Terminal}/u.test(ch) && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      if (looksLikeProse && ch === "!" && /\bis$/.test(text.slice(0, i))) continue;
      if (ch === ".") return false;
      sentence = true;
    }
    if (ch === "?") {
      if (text[i + 1] === "?") i++;
      else if (text[i + 1] !== ".") nested++;
    }
    if (ch === ":") {
      if (!nested) {
        if (looksLikeProse && innerColon < 0) return false;
        const label = /\s+\p{Lu}\p{Ll}+$/u.exec(text.slice(0, i));
        return !label || !proseLabel(text.slice(label.index));
      }
      nested--;
      if (!nested && looksLikeProse) {
        // "Check the logs: error at 10:30" has two colons, but the
        // words before the first one cannot form a branch operand.
        const operand = text.slice(punctuationEnd, i);
        const alternate = text.slice(i + 1);
        if (!IS_EXPRESSION.test(operand) && !/\s$/.test(operand)) return false;
        if (startsWithProse(alternate, true) && !IS_EXPRESSION.test(alternate)) return false;
        innerColon = i;
      }
    }
  }
  // Only a clipped branch is ambiguous. In "Why? total()? Check the
  // logs" there is no matching colon before the end of the preview.
  return !sentence && (!looksLikeProse || (innerColon >= 0 && /\s/.test(text[innerColon - 1])));
}

function continuesExpression(rest: string): boolean {
  const suffix = rest.replace(/^\s*!*\s*/, "");
  return /^(?:as|satisfies|instanceof|in)\b/.test(suffix) ||
    /^(?:[:?+*/%&|^<>=\[-]|\.[\p{ID_Continue}$#])/u.test(suffix);
}

// Literals and comments have already been masked. Match the first
// closing delimiter at this depth, starting just inside the open group.
function groupEnd(text: string, contentStart: number): number {
  let depth = 1;
  for (let i = contentStart; i < text.length; i++) {
    if ("([{".includes(text[i])) depth++;
    if (")]}".includes(text[i])) depth--;
    if (!depth) return i + 1;
  }
  return -1;
}

function startsWithProse(text: string, afterCall = false): boolean {
  const words = /^\s*(\p{L}+)\s+([\p{L}\p{N}]+)/u.exec(text);
  if (afterCall && words && DECLARATION_WORD.test(words[1])) return false;
  return !!words && !PREFIX_WORD.test(words[1]) && !PREFIX_WORD.test(words[2]) && !DECLARATION_WORD.test(words[2]);
}

function proseLabel(text: string, before = ""): boolean {
  const label = QUESTION_LABEL.exec(text);
  if (!label) return false;
  const rest = text.slice(label[0].length);
  if (PREFIX_WORD.test(label[1])) {
    const name = /^\s+[$\p{ID_Continue}]+(?:\.[$\p{ID_Continue}]+)*/u.exec(rest)?.[0];
    if (name) {
      const call = rest[name.length] === "(" || rest[name.length] === "[";
      const end = call ? groupEnd(rest, name.length + 1) : name.length;
      if (end < 0) return false;
      const tail = rest.slice(end).trimStart();
      if (/^[)}\]]/.test(tail)) return false;
      if (tail.startsWith(",") && before.lastIndexOf("[") > before.lastIndexOf("]")) {
        // A comma can separate array elements or prose clauses. Only
        // look within this bracket for a second label or sentence ending.
        const close = groupEnd(tail, 0);
        const next = tail.slice(1, close < 0 ? undefined : close - 1).trim();
        // A bare identifier cannot precede a number without an operator.
        // Keep subtraction ("offset - 1") distinct from "not -1".
        return NEXT_LABEL.test(next) || /[.。]$/.test(next) || /^not\s+[+-]\.?\d/i.test(next) || startsWithProse(next);
      }
      if (tail.startsWith(";")) {
        // A semicolon can separate two labels, or a description such as
        // "new data" from a following sentence. Keep bare code operands.
        const next = tail.slice(1).trimStart();
        if (/^(?:default\s*:|case\s)/.test(next) && SWITCH_CLAUSE.test(before)) return false;
        return NEXT_LABEL.test(next) ||
          (label[1] === "new" && !call && /^\p{Ll}\p{L}*$/u.test(name.trim()) &&
            /^\p{L}+(?:\s+\p{L}+)+[.!?]/u.test(next));
      }
    }
  }
  return !continuesExpression(rest);
}

function proseBoundary(before: string, after: string, grouped: boolean): boolean {
  // Only an operator at the depth of the question mark can belong to
  // its condition. Preserve the delimiters for calls and index access.
  let outer = "";
  for (let i = 0; i < before.length; i++) {
    outer += before[i];
    if (!"([{".includes(before[i])) continue;
    const end = groupEnd(before, i + 1);
    if (end < 0) continue;
    i = end - 1;
    outer += before[i];
  }
  // Comparisons can occur in either code or prose. An assignment still
  // rules out a prose boundary. Keep the two distinct for this check.
  const normalized = outer.replace(/[!=]==?|[<>]=?/g, ">");
  if (!PROSE_BOUNDARY.test(normalized.replace(PROSE_OPENER, "$1"))) return false;
  const statement = normalized.slice(normalized.lastIndexOf(";") + 1);
  if (!/(?:&&|\|\||\?\?|>)\s*\S/.test(statement)) return true;
  // A return expression can contain arbitrary arithmetic. A comparison
  // alone, however, can be the subject of a question with a prose label.
  if (/(?:^|[{}):])\s*(?:return|throw|yield)\b/.test(statement)) return false;
  // A sign-off can precede the closing bracket. A nested call's closing
  // parenthesis, on the other hand, leaves the enclosing group unfinished.
  if (!grouped || groupEnd(after, 0) >= 0) return true;
  // At the cut, "current?." may still be waiting for a property and
  // "Result: new Date()" may be two valid branches. Require prose.
  return startsWithProse(after) || /(?<!\?)[.。]\s+\S/u.test(after) ||
    (QUESTION_LABEL.test(after) && /[.。](?=\s|$)|;\s*\p{L}+:/u.test(after));
}

function conditional(before: string, after: string, grouped: boolean): boolean {
  const condition = CONDITION.exec(before);
  const typeTest = TYPE_TEST.test(before);
  if (!condition && !typeTest) return false;
  // A wrapped sentence can itself quote a comparison or function call.
  const wrapped = /[;)}]\s+[([]\s*([^;{}]*)$/u.exec(before);
  if (wrapped && startsWithProse(wrapped[1])) return false;
  const call = CALL_BRANCH.exec(after);
  // An excerpt can end inside an argument or property before either
  // branch is visible, e.g. "price({tax: taxable ? tax".
  const boundary = proseBoundary(before, after, grouped);
  if (!call && !BRANCHES.test(after)) {
    const clipped = /^[([]\s*\p{Ll}/u.test(condition?.[0] ?? "") && /^\s*[$\p{ID_Continue}.]*\s*$/u.test(after);
    return grouped && (!boundary || clipped);
  }
  // Only consider a new sentence after a statement or closing delimiter.
  if (!boundary) return true;
  if (!call) return !proseLabel(after, before);

  // An argument can have its own colons. Look past the whole call before
  // deciding whether it begins a sentence ("return null? total() throws").
  const end = groupEnd(after, call[0].length);
  if (end < 0) return true;
  const rest = after.slice(end);
  if (continuesExpression(rest)) {
    const punctuation = /^\s*[!?]+(?=\s)/.exec(rest);
    return !punctuation || continuesCallBranch(rest, punctuation[0].length);
  }
  if (/^\s*\p{Sentence_Terminal}(?=\s|$)/u.test(rest)) return false;
  if (!/^\s+\p{L}/u.test(rest)) return true;
  return (typeTest || /^\p{Ll}[\p{ID_Continue}.]*$/u.test(condition?.[1] ?? "")) &&
    !/\p{Sentence_Terminal}(?=\s|$)/u.test(rest);
}

// Only used on legacy excerpts (at most 200 characters). Track the last
// significant token without consuming it as part of a pattern. In particular,
// a question mark before a path is still visible and obj.await is an operand.
function selectionProse(body: string): string {
  let prose = "";
  let expressionStart = true;
  let operand = false;
  let parameters = false;
  let previous = "";
  let words = 0;
  let lineBreak = false;
  const groupedQuestions = new Set<number>();
  const proseLabels = new Set<number>();
  // Closing a control condition or a statement block permits a new
  // statement. Closing a call or an object leaves a value to divide.
  const statements: boolean[] = [];
  while (body) {
    // Outside code groups, two ordinary words in sequence introduce an
    // explanation. Its globs and quoted questions aren't comments or strings.
    if (words >= 2 && !statements.length && /^[\s./*'"\x60]/.test(body)) break;
    const comment = COMMENT.exec(body)?.[0];
    // In prose an apostrophe can end a word or join two parts of one.
    // After an operator, even return'with no space' starts a string.
    const apostrophe: boolean = body.startsWith("'") && !expressionStart && /\p{L}$/u.test(prose);
    const literal: string | undefined = apostrophe ? undefined :
      STRING_LITERAL.exec(body)?.[0] ?? LINK.exec(body)?.[0] ?? (expressionStart ? REGEXP_LITERAL.exec(body)?.[0] : undefined);
    const token: string = comment ?? literal ?? TOKEN.exec(body)![0];
    body = body.slice(token.length);
    if (token === "(") {
      if (!statements.length) parameters = PARAMETER_START.test(prose);
      statements.push(CONTROL.test(previous) || DECLARATION.test(prose));
    }
    if (token === "{") statements.push(previous === ")" ? expressionStart : BLOCK.test(previous));
    if (token === "[") statements.push(false);
    if (token === "?" && statements.length) groupedQuestions.add(prose.length);
    // Outside a group, a prose label must not start a conditional. Inside
    // a group keep object properties and case labels as code boundaries.
    const label = token === ":" && !statements.length && !TYPED_BINDING.test(prose) &&
      !(previous === ")" && parameters) && !/\?[^;]*$/.test(prose);
    // A type annotation can follow an optional member or parameter. A
    // colon in the user's next sentence (including a smiley) is unrelated.
    if (token === ":" && statements.length) prose = prose.replace(/\?\s*$/, " ");
    if (label) proseLabels.add(prose.length);
    prose += comment ? " " : literal ? "x" : token;
    if (comment || !token.trim()) {
      if (/[\r\n\u2028\u2029]/.test(token)) lineBreak = true;
      continue;
    }
    const word: string = previous === "." ? "" : token;
    // The value in "= index in'...'" is an operand, even if the closing
    // quote was cut off. Only a prose word can introduce "The return's".
    const possessive: boolean = words === 1 && /^['’]s?(?=\s|$)/u.test(body);
    // A type can follow a value, but "Display as dialog title" starts with
    // prose. Only a declaration colon, never a prose label, expects a type.
    const cast = !words && !expressionStart && (word === "as" || word === "satisfies" || word === "extends");
    const typeOperator: boolean = (operand && previous === ":" || /^(?:as|satisfies|extends)$/.test(previous)) &&
      /^(?:keyof|readonly|unique|infer)$/.test(word);
    const predicate = word === "is" && /\)\s*:\s*[$\p{ID_Continue}]+\s+is$/u.test(prose);
    const namespace = word === "namespace" && /^\s+[$\p{ID_Continue}.]+\s*\{/u.test(body);
    const keyword = predicate || namespace || DECLARATION_WORD.test(word) || PREFIX_WORD.test(word) || CONTROL.test(word);
    words = !operand && /^\p{L}+$/u.test(word) && (possessive || !keyword) ? words + 1 : 0;
    // Prefix negation still expects an operand. A postfix non-null
    // assertion leaves a value that can be divided, as in "samples! / n".
    // A non-null assertion cannot cross a line break, including one in a comment.
    if (token === "!") {
      expressionStart ||= lineBreak;
    } else {
      expressionStart = token === ")" || token === "}" || token === "]" ? statements.pop() === true :
        PREFIX_OPERATOR.test(token) || PREFIX_WORD.test(word);
    }
    lineBreak = false;
    operand = cast || typeOperator || (expressionStart && !label && !BLOCK.test(word) && word !== "}");
    previous = word;
  }
  // Mask only the operator. Removing its condition can expose an earlier
  // optional chain as a question or hide the start of a nested condition.
  // A label cannot introduce a condition, but a second label after a
  // semicolon is evidence for prose when looking ahead from a question.
  const prefix = prose.replace(/:/g, (colon, i) => proseLabels.has(i) ? " " : colon);
  const visible = prefix.replace(/\?(?=\s|$)/g, (mark, i) =>
    conditional(prefix.slice(0, i), prose.slice(i + 1) + body, groupedQuestions.has(i)) ? " " : mark);
  const explanation = body.replace(/[^\s?]*\/\*[^\s?]*/g, "path");
  return (visible + explanation).replace(PROSE_OPENER, "$1").replace(/([?؟？])[)\]]+/g, "$1").replace(/["'“”‘’\x60]/g, "")
    .replace(/\s+\([^()]*\)(?=\?)/g, "").replace(/(\p{L})\.(?=\p{L})/gu, "$1");
}

// A stored first prompt may be a literal quotation. Require a recognizable
// fragment of the corresponding editor output before dismissing an open tag.
function editorFragment(tag: string, body: string): boolean {
  // Only an actual line break ends a line comment. In old folded copies a
  // comment and a separate question can be identical. Prefer the code in
  // that case. Newly captured literal questions keep their typed attribution.
  const prose = tag === "ide_selection" ? selectionProse(body) : body;
  // A question can stand alone after a sentence or a declaration.
  const question = /(?:\p{L}['’]?|[\p{N}\p{Sentence_Terminal};:…—–)\]}])\s+[\p{L}\p{M}'’-]+[ \t]*[?؟]!*(?=\s|$)/u;
  if (question.test(prose) || /\p{L}？(?=\s|$)/u.test(prose)) return false;
  if (/^\s*# Notes\b/.test(body)) return true;
  if (tag === "ide_selection") {
    // Use the same comment-free declaration prefix as the annotation check.
    return SELECTED_BINDING.test(prose) || SELECTED_FUNCTION.test(body) || /^\s*return\s+[\w$]+[.(]/.test(body);
  }
  if (tag === "ide_opened_file") return /^\s*(?:[\w.-]+[/\\])+[\w.-]+\.\w+\b/.test(body);
  return tag === "browser_instruction" &&
    /^\s*(?:Open the following browser tabs\.|Browser tools are available\. Open a tab\b)/.test(body);
}

type NoteContext = { truncated?: boolean; legacyExcerpt?: boolean };

function splitNotes(prompt: string, { truncated, legacyExcerpt }: NoteContext = {}): { before: string; notes: string; own: string } {
  let before = "";
  const notes: string[] = [];
  let offset = 0;
  while (offset < prompt.length) {
    const marks = BEFORE_NOTES.exec(prompt.slice(offset))?.[0] ?? "";
    const opening = offset + marks.length;
    const tag = EDITOR_TAG.exec(prompt.slice(opening));
    if (!tag) break;
    const start = opening + tag[0].length;
    const close = `</${tag[1]}>`;
    const end = prompt.indexOf(close, start);
    const body = prompt.slice(start);
    const block = end === start || (legacyExcerpt && end < 0 && editorFragment(tag[1], body)) ||
      (truncated && /^\s+# /.test(body)) || ((end >= 0 || truncated) &&
      /^(?:[\r\n#\p{L}\p{N}_]|\s+(?:Browser tools\b|The user (?:opened|selected)\b))/u.test(body));
    if (!block && body && !HEADING.test(body)) break;
    before += notes.length ? marks.trimStart() : marks;
    offset = end < 0 ? prompt.length : end + close.length;
    notes.push(prompt.slice(opening, offset));
  }
  return { before, notes: notes.join("\n"), own: prompt.slice(offset) };
}

export function withoutEditorNotes(prompt: string, context?: NoteContext): string {
  const { before, notes, own } = splitNotes(prompt, context);
  return notes ? `${before} ${own}` : prompt;
}

// A prompt for a place that keeps only its start. One note can be longer than what is kept, so the notes go behind the prompt.
export function ownWordsFirst(prompt: string): string {
  const { before, notes, own } = splitNotes(prompt);
  return notes && own.trim() ? `${before}${own.trim()}\n${notes.trim()}` : prompt;
}
