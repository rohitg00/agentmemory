// The VS Code extension of Claude Code puts the open file, the selected text and its browser instructions in front of a prompt.
// Only there do they count, so a prompt that is about these tags keeps its words.
const EDITOR_NOTES = /^(?:\s*<(ide_[a-z_]+|browser_instruction)>[\s\S]*?(?:<\/\1>|$))+/;

export function withoutEditorNotes(prompt: string): string {
  return prompt.replace(EDITOR_NOTES, "").trimStart();
}

// A prompt for a place that keeps only its start. One note can be longer than what is kept, so the notes go behind the prompt.
export function ownWordsFirst(prompt: string): string {
  const own = withoutEditorNotes(prompt);
  const notes = prompt.slice(0, prompt.length - own.length).trim();
  return own && notes ? `${own}\n${notes}` : prompt;
}
