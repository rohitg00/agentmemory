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

// Only used on legacy excerpts (at most 200 characters). Read literals in
// order so quotes in a regular expression and slashes in a string stay there.
// A slash after an operand is division. Only start a pattern where a new
// expression is expected, or a later slash could swallow an entire question.
const EXPRESSION_START = /(?:^|=>|[=(:,!&|?;{}\[]|\b(?:return|throw|case|yield|typeof|void|await)\b)/;
const REGEXP_LITERAL = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[\r\n])+\/[dgimsuvy]*/;
const STRING_LITERAL = /(["\x60]|(?<!\p{L})')(?:\\.|(?!\1)[^\\])*(?:\1|$)/u;
const COMMENT = /\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$)|\/\/[^\r\n]*(?=[\r\n]|$)/;
// Comments, like whitespace, leave the preceding significant token unchanged.
const BEFORE_PATTERN = EXPRESSION_START.source + "(?:\\s|" + COMMENT.source + ")*";
const CODE_TEXT = new RegExp([BEFORE_PATTERN + REGEXP_LITERAL.source, STRING_LITERAL.source, COMMENT.source].join("|"), "gu");

// A stored first prompt may be a literal quotation. Require a recognizable
// fragment of the corresponding editor output before dismissing an open tag.
function editorFragment(tag: string, body: string): boolean {
  // Only an actual line break ends a line comment. In old folded copies a
  // comment and a separate question can be identical. Prefer the code in
  // that case. Newly captured literal questions keep their typed attribution.
  const prose = tag === "ide_selection" ? body.replace(CODE_TEXT, " ") : body;
  if (/(?:\p{L}\s+[\p{L}'’-]+\?|\p{L}？)(?=\s|$)/u.test(prose)) return false;
  if (/^\s*# Notes\b/.test(body)) return true;
  if (tag === "ide_selection") return /^\s*(?:(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*[:=]|(?:export\s+)?function\s+[\w$]+\s*\(|return\s+[\w$]+[.(])/.test(body);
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
