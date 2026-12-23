// The VS Code extension of Claude Code puts the open file, the selected text and its browser instructions in front of a prompt.
// Only there do they count, so a prompt that is about these tags keeps its words. The text of a note starts right behind its tag,
// so a tag with a space behind it is the person's own. A note can be cut off before it closes. An open tag is then only a note's
// when a word, a heading or nothing follows it.
const EDITOR_NOTES = /^(?:\s*<(ide_[a-z_]+|browser_instruction)>(?:(?! )[\s\S]*?<\/\1>|(?=[#\w]|$)[\s\S]*$))+/;
// "#\d" and not "#\d+", because the rest can be digits too, and a long number would then be tried at each of them.
export const ATTACHMENT = /\[(?:Image|Pasted text|File)(?: #\d|: source:)[^\][]*\]/gi;
export const WRAPPER = /<\/?(?:user_query|USER_REQUEST)>/g;
// What tools put in front of those notes.
const BEFORE_NOTES = new RegExp(`^(?:\\s|${WRAPPER.source}|${ATTACHMENT.source})*`, "i");

function splitNotes(prompt: string): { before: string; notes: string; own: string } {
  const before = BEFORE_NOTES.exec(prompt)?.[0] ?? "";
  const notes = EDITOR_NOTES.exec(prompt.slice(before.length))?.[0] ?? "";
  return { before, notes, own: prompt.slice(before.length + notes.length) };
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
