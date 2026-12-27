// The VS Code extension of Claude Code puts the open file, the selected text and its browser instructions in front of a prompt.
// An opening tag on its own line can introduce a question about the tag.
// A cut-off note after whitespace needs a recognizable editor heading, even
// in older excerpts where line breaks became spaces.
const EDITOR_TAG = /^\s*<(ide_[a-z_]+|browser_instruction)>/;
const NOTE_BODY = /^(?:[#\p{L}\p{N}_]|$|\s+(?:(?:# )?Browser tools\b|The user (?:opened|selected)\b))/u;
// An excerpt has a space for a line break. Behind the tag of a note that is cut off it would look like the person's own words.
export const NOTE_START = /(<(?:ide_[a-z_]+|browser_instruction)>)\s+/g;
// "#\d" and not "#\d+", because the rest can be digits too, and a long number would then be tried at each of them.
export const ATTACHMENT = /\[(?:Image|Pasted text|File)(?: #\d|: source:)[^\][]*\]/gi;
export const WRAPPER = /<\/?(?:user_query|USER_REQUEST)>/g;
// What tools put in front of those notes.
const BEFORE_NOTES = new RegExp(`^(?:\\s|${WRAPPER.source}|${ATTACHMENT.source})*`, "i");

function splitNotes(prompt: string): { before: string; notes: string; own: string } {
  const before = BEFORE_NOTES.exec(prompt)?.[0] ?? "";
  let offset = before.length;
  while (offset < prompt.length) {
    const tag = EDITOR_TAG.exec(prompt.slice(offset));
    if (!tag) break;
    const start = offset + tag[0].length;
    const close = `</${tag[1]}>`;
    const end = prompt.indexOf(close, start);
    const multiline = end >= 0 && (prompt[start] === "\n" || prompt[start] === "\r");
    if (end !== start && !multiline && !NOTE_BODY.test(prompt.slice(start))) break;
    offset = end < 0 ? prompt.length : end + close.length;
  }
  return { before, notes: prompt.slice(before.length, offset), own: prompt.slice(offset) };
}

export function withoutEditorNotes(prompt: string): string {
  const { before, notes, own } = splitNotes(prompt);
  return notes ? `${before} ${own}` : prompt;
}

// A prompt for a place that keeps only its start. One note can be longer than what is kept, so the notes go behind the prompt.
export function ownWordsFirst(prompt: string): string {
  const { before, notes, own } = splitNotes(prompt);
  return notes && own.trim() ? `${before}${own.trim()}\n${notes.trim()}` : prompt;
}
