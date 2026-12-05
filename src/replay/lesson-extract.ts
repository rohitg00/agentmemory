const LESSON_MIN_LENGTH = 20;
const LESSON_MAX_LENGTH = 220;
const LESSON_MIN_WORDS = 4;

const TRIGGER_WORDS = "always|never|don['’]?t|do not|make sure|remember to|prefer|avoid|note:|caveat:|warning:";
const LESSON_TRIGGER = new RegExp(
  `(?<![\\p{L}\\p{N}_\\-\\[\\]/|.\`@#$])(?:${TRIGGER_WORDS})(?![\\p{L}\\p{N}_\\-\\[\\]/|\`$]|\\.[\\p{L}\\p{N}])`,
  "iu",
);

const BLOCK_MARKER = /^(?:[-*+•]|\d{1,3}[.)]|#{1,6}|>)\s+/;
const HEADING_MARKER = /^#{1,6}\s/;
const CODE_FENCE = /^(`{3,}|~{3,})(.*)$/;
const SENTENCE_END = new Set([".", "!", "?"]);
const SENTENCE_CLOSERS = new Set([")", "]", "\"", "'", "”", "’", "*", "_", "`"]);
const LEADING_ABBREVIATIONS = new Set([
  "e.g", "i.e", "vs", "cf", "approx", "incl", "esp", "resp",
  "mr", "mrs", "ms", "dr", "prof", "st", "sr", "no", "fig",
]);
const CLOSING_ABBREVIATIONS = new Set(["etc", "al", "jr", "inc", "ltd", "co", "corp"]);
const INITIALISM = /^(?:\p{L}\.)+\p{L}$/u;
const DANGLING_WORDS = new Set([
  "and", "or", "but", "nor", "to", "of", "the", "a", "an", "with", "for", "from", "into",
  "by", "as", "if", "than", "because", "unless", "until", "never", "always", "your", "their",
  "its", "our", "my", "versus",
]);
const DANGLING_END = /(?:…|\.\.\.|[,:;—–\-/&])$/;
const TRAILING_SENTENCE_MARKS = /[.!*_`"'”’)\]\s]+$/;
const QUESTION_END = /\?[*_`"'”’)\]\s]*$/;

interface TextBlock {
  text: string;
  listItem: boolean;
}

interface Sentence {
  text: string;
  terminator: "." | "!" | "?" | "ambiguous" | null;
}

type Boundary = "continue" | "split" | "ambiguous";
const INLINE_CODE = /`[^`]*`/g;

function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

function splitBlocks(text: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  let lines: string[] = [];
  let listItem = false;
  let fence = "";
  const flush = () => {
    if (lines.length > 0) blocks.push({ text: lines.join(" "), listItem });
    lines = [];
    listItem = false;
  };
  for (const line of text.split(/\r\n|\r|\n/)) {
    const trimmed = line.trim();
    const fenceMatch = CODE_FENCE.exec(trimmed);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()) fence = "";
      continue;
    }
    if (fenceMatch && (fenceMatch[1][0] === "~" || !fenceMatch[2].includes("`"))) {
      flush();
      fence = fenceMatch[1];
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    const marker = BLOCK_MARKER.exec(trimmed);
    if (marker) {
      flush();
      listItem = !HEADING_MARKER.test(trimmed);
      lines.push(trimmed.slice(marker[0].length));
      continue;
    }
    lines.push(trimmed);
  }
  flush();
  return blocks;
}

function tokenBeforeDot(text: string, start: number, dot: number): string {
  let from = dot;
  while (from > start && dot - from < 12 && !isSpace(text[from - 1])) from--;
  if (from > start && !isSpace(text[from - 1])) return "";
  return text.slice(from, dot).replace(/^[("'“‘[]+/, "");
}

function boundaryAfterDot(text: string, start: number, dot: number, next: number): Boundary {
  const token = tokenBeforeDot(text, start, dot);
  if (!token) return "split";
  const lower = token.toLowerCase();
  const following = text[next];
  if (lower === "no") return /\d/.test(following) ? "continue" : "split";
  if (LEADING_ABBREVIATIONS.has(lower)) return "continue";
  const abbreviated = CLOSING_ABBREVIATIONS.has(lower) || INITIALISM.test(token) || /^\p{Lu}$/u.test(token);
  if (!abbreviated) return "split";
  return /\p{Lu}/u.test(following) ? "ambiguous" : "continue";
}

function splitSentences(block: string): Sentence[] {
  const sentences: Sentence[] = [];
  const n = block.length;
  let start = 0;
  let i = 0;
  let unclosedCode = false;
  while (i < n) {
    if (block[i] === "`" && !unclosedCode) {
      const close = block.indexOf("`", i + 1);
      if (close < 0) unclosedCode = true;
      i = close < 0 ? i + 1 : close + 1;
      continue;
    }
    if (!SENTENCE_END.has(block[i])) {
      i++;
      continue;
    }
    const mark = block[i];
    let end = i + 1;
    while (end < n && SENTENCE_END.has(block[end])) end++;
    while (end < n && SENTENCE_CLOSERS.has(block[end])) end++;
    if (end < n && !isSpace(block[end])) {
      i = end;
      continue;
    }
    let next = end;
    while (next < n && isSpace(block[next])) next++;
    const boundary = next < n && mark === "." && end === i + 1 ? boundaryAfterDot(block, start, i, next) : "split";
    if (boundary === "continue") {
      i = next;
      continue;
    }
    const question = block.slice(i, end).includes("?");
    const terminator = boundary === "ambiguous" ? "ambiguous" : question ? "?" : (mark as "." | "!");
    sentences.push({ text: block.slice(start, end).trim(), terminator });
    start = next;
    i = next;
  }
  const rest = block.slice(start).trim();
  if (rest) sentences.push({ text: rest, terminator: null });
  return sentences;
}

function countOf(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) count++;
  return count;
}

function balanced(text: string, open: string, close: string): boolean {
  return countOf(text, open) === countOf(text, close);
}

export function isUsableLesson(content: string): boolean {
  const text = content.trim();
  if (text.length < LESSON_MIN_LENGTH || text.length > LESSON_MAX_LENGTH) return false;
  if (text.split(/\s+/).length < LESSON_MIN_WORDS) return false;
  if (QUESTION_END.test(text.replace(INLINE_CODE, "code"))) return false;
  if (countOf(text, "**") % 2 !== 0) return false;
  if (countOf(text, "`") % 2 !== 0) return false;
  if (!balanced(text, "[[", "]]") || !balanced(text, "[", "]") || !balanced(text, "(", ")")) return false;
  if (DANGLING_END.test(text)) return false;
  const body = text.replace(TRAILING_SENTENCE_MARKS, "");
  if (DANGLING_END.test(body)) return false;
  const lastWord = body.slice(body.lastIndexOf(" ") + 1).toLowerCase();
  return !DANGLING_WORDS.has(lastWord);
}

export function extractLessonSentences(text: string): string[] {
  const lessons: string[] = [];
  for (const block of splitBlocks(text)) {
    for (const sentence of splitSentences(block.text)) {
      if (sentence.terminator === "?" || sentence.terminator === "ambiguous") continue;
      if (sentence.terminator === null && !block.listItem) continue;
      if (sentence.text.length > LESSON_MAX_LENGTH * 2) continue;
      const candidate = sentence.text.replace(/\s+/g, " ");
      if (LESSON_TRIGGER.test(candidate.replace(INLINE_CODE, " ")) && isUsableLesson(candidate)) lessons.push(candidate);
    }
  }
  return lessons;
}

