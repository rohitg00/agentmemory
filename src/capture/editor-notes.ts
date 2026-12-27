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

function splitNotes(prompt: string, truncated = false): { before: string; notes: string; own: string } {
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
    const block = end === start || ((end >= 0 || truncated) &&
      /^(?:[\r\n#\p{L}\p{N}_]|\s+(?:# |Browser tools\b|The user (?:opened|selected)\b))/u.test(body));
    if (!block && body && !HEADING.test(body)) break;
    before += notes.length ? marks.trimStart() : marks;
    offset = end < 0 ? prompt.length : end + close.length;
    notes.push(prompt.slice(opening, offset));
  }
  return { before, notes: notes.join("\n"), own: prompt.slice(offset) };
}

export function withoutEditorNotes(prompt: string, { truncated = false } = {}): string {
  const { before, notes, own } = splitNotes(prompt, truncated);
  return notes ? `${before} ${own}` : prompt;
}

// A prompt for a place that keeps only its start. One note can be longer than what is kept, so the notes go behind the prompt.
export function ownWordsFirst(prompt: string): string {
  const { before, notes, own } = splitNotes(prompt);
  return notes && own.trim() ? `${before}${own.trim()}\n${notes.trim()}` : prompt;
}
