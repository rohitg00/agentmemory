const LESSON_MIN_LENGTH = 20;
const LESSON_MAX_LENGTH = 220;
const LESSON_MIN_WORDS = 4;

const TRIGGER_WORDS = "always|never|don['’]?t|do not|make sure|remember to|prefer|avoid|note:|caveat:|warning:";
const LESSON_TRIGGER = new RegExp(
  `(?<![\\p{L}\\p{N}_\\-\\[\\]/|.\`@#$])(?:${TRIGGER_WORDS})(?![\\p{L}\\p{N}_\\-\\[\\]/|\`$]|\\.[\\p{L}\\p{N}])`,
  "iu",
);

const LESSON_START = new RegExp(`^[*_"'“‘(\\[]*(?:${TRIGGER_WORDS})(?![\\p{L}\\p{N}_])`, "iu");

const BLOCK_MARKER = /^(?:[-*+•]|\d{1,3}[.)]|#{1,6}|>)\s+/;
const HEADING_MARKER = /^#{1,6}\s/;
const EMPTY_HEADING = /^#{1,6}[ \t]*$/;
const LIST_MARKER = /^(?:[-*+•]|\d{1,3}[.)])(\s+)/;
const CODE_LIST_MARKER = /^(?:[-*+]|\d{1,3}[.)])([ \t]+)/;
const CODE_FENCE = /^(`{3,}|~{3,})(.*)$/;
const SETEXT_UNDERLINE = /^(?:=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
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
  uncertainStart: boolean;
}

type Boundary = "continue" | "split" | "ambiguous";

function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

function columnsOf(prefix: string, column: number): number {
  for (const ch of prefix) column = ch === "\t" ? column + 4 - (column % 4) : column + 1;
  return column;
}

function splitBlocks(text: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  let lines: string[] = [];
  let listItem = false;
  let paragraphQuoteDepth: number | undefined;
  const quoteMarker = /^>[ \t]?/;
  const itemsByQuote: number[][] = [];
  let fence = "";
  let fenceIndent = 0;
  let fenceQuoteDepth = 0;
  const flush = () => {
    if (lines.length > 0) blocks.push({ text: lines.join(" "), listItem });
    lines = [];
    listItem = false;
    paragraphQuoteDepth = undefined;
  };
  const closeDeeperQuotes = (quoteDepth: number) => {
    if (itemsByQuote.length > quoteDepth + 1) itemsByQuote.length = quoteDepth + 1;
    if (fenceQuoteDepth > quoteDepth) fence = "";
  };
  const skipCommentBlock = (line: string, start: number, quoteDepth: number, itemIndent: number) => {
    let close = line.indexOf("-->", start);
    while (close >= 0) {
      const suffix = line.slice(close + 3).trimStart();
      if (!suffix.startsWith("<!--")) {
        fence = "";
        if (suffix) blocks.push({ text: suffix.trimEnd(), listItem: quoteDepth > 0 || itemIndent > 0 });
        return;
      }
      line = suffix;
      close = line.indexOf("-->", 4);
    }
    fence = "comment";
    fenceIndent = itemIndent;
    fenceQuoteDepth = quoteDepth;
  };
  nextLine: for (const rawLine of text.split(/\r\n|\r|\n/)) {
    let line = rawLine;
    let lineColumn = 0;
    let containerColumn = 0;
    const enterQuote = (marker: string, indent: number) => {
      const markerColumn = containerColumn + indent;
      lineColumn = columnsOf(marker, markerColumn);
      containerColumn = markerColumn + marker.length;
    };
    for (let quoteDepth = 0; ; quoteDepth++) {
      const left = line.trimStart();
      const leading = line.length - left.length;
      const relativeColumn = (end: number) => columnsOf(line.slice(0, end), lineColumn) - containerColumn;
      const indent = relativeColumn(leading);
      if (fence && quoteDepth === fenceQuoteDepth) {
        if (fence === "comment") {
          if (!left || indent >= fenceIndent) {
            skipCommentBlock(left, 0, quoteDepth, fenceIndent);
            continue nextLine;
          }
        } else if (fence === "indented") {
          if (!left || indent >= fenceIndent + 4) continue nextLine;
        } else if (!left || indent >= fenceIndent) {
          const closer = indent < fenceIndent + 4 ? CODE_FENCE.exec(left) : null;
          if (closer && closer[1][0] === fence[0] && closer[1].length >= fence.length && !closer[2].trim()) fence = "";
          continue nextLine;
        }
        fence = "";
      }

      const items = itemsByQuote[quoteDepth] ??= [];
      const itemContent = () => items[items.length - 1] ?? 0;
      const itemCount = items.length;
      while (left && items.length > 0 && indent < itemContent()) items.pop();
      if (items.length < itemCount) {
        closeDeeperQuotes(quoteDepth);
        if (paragraphQuoteDepth !== undefined && paragraphQuoteDepth > quoteDepth) flush();
      }
      const inParagraph = paragraphQuoteDepth === quoteDepth && itemCount === items.length;

      const blockIndent = indent < itemContent() + 4;
      if (blockIndent) {
        if (left.startsWith("<!--")) {
          flush();
          closeDeeperQuotes(quoteDepth);
          skipCommentBlock(left, 4, quoteDepth, itemContent());
          continue nextLine;
        }
        if (EMPTY_HEADING.test(left) || THEMATIC_BREAK.test(left) || (inParagraph && SETEXT_UNDERLINE.test(left))) {
          flush();
          closeDeeperQuotes(quoteDepth);
          continue nextLine;
        }
        const quote = left.match(quoteMarker);
        if (quote) {
          if (itemsByQuote.length === quoteDepth + 1 && !(paragraphQuoteDepth !== undefined && paragraphQuoteDepth > quoteDepth)) flush();
          enterQuote(quote[0], indent);
          line = left.slice(quote[0].length);
          continue;
        }
      }

      const codeMarker = CODE_LIST_MARKER.exec(left);
      const markerEnd = codeMarker ? leading + codeMarker[0].length - codeMarker[1].length : 0;
      const contentColumn = codeMarker ? relativeColumn(leading + codeMarker[0].length) : 0;
      const padding = codeMarker ? contentColumn - relativeColumn(markerEnd) : 0;
      const ordinal = codeMarker ? Number.parseInt(codeMarker[0], 10) : NaN;
      const canStartQuotedList = !inParagraph || Number.isNaN(ordinal) || ordinal === 1;
      if (codeMarker && canStartQuotedList && padding <= 4 && blockIndent) {
        let afterMarker = left.slice(codeMarker[0].length);
        let quote = afterMarker.match(quoteMarker);
        const itemColumns = [contentColumn];
        while (!quote) {
          const nestedMarker = afterMarker.match(CODE_LIST_MARKER);
          if (!nestedMarker) break;
          const markerColumn = containerColumn + itemColumns[itemColumns.length - 1];
          const markerWidth = nestedMarker[0].length - nestedMarker[1].length;
          const nestedContentColumn = columnsOf(nestedMarker[0], markerColumn);
          if (nestedContentColumn - markerColumn - markerWidth > 4) break;
          itemColumns.push(nestedContentColumn - containerColumn);
          afterMarker = afterMarker.slice(nestedMarker[0].length);
          quote = afterMarker.match(quoteMarker);
        }
        if (quote) {
          flush();
          closeDeeperQuotes(quoteDepth);
          for (const column of itemColumns) items.push(column);
          enterQuote(quote[0], itemContent());
          line = afterMarker.slice(quote[0].length);
          continue;
        }
      }

      closeDeeperQuotes(quoteDepth);
      fenceQuoteDepth = quoteDepth;
      const trimmed = left.trimEnd();
      if (trimmed && lines.length === 0 && !blockIndent) {
        fence = "indented";
        fenceIndent = itemContent();
        continue nextLine;
      }
      if (codeMarker && codeMarker[0].length < trimmed.length && padding > 4) {
        flush();
        items.push(relativeColumn(markerEnd) + 1);
        fence = "indented";
        fenceIndent = itemContent();
        continue nextLine;
      }
      const listMarker = LIST_MARKER.exec(trimmed);
      if (listMarker) items.push(codeMarker ? contentColumn : relativeColumn(leading + listMarker[0].length));
      const fenceMatch = blockIndent
        ? CODE_FENCE.exec(trimmed) ?? (listMarker ? CODE_FENCE.exec(trimmed.slice(listMarker[0].length)) : null)
        : null;
      if (fenceMatch && (fenceMatch[1][0] === "~" || !fenceMatch[2].includes("`"))) {
        flush();
        fence = fenceMatch[1];
        fenceIndent = itemContent();
        continue nextLine;
      }
      if (!trimmed) {
        flush();
        continue nextLine;
      }
      const marker = BLOCK_MARKER.exec(trimmed);
      if (marker) {
        flush();
        const content = trimmed.slice(marker[0].length);
        listItem = !HEADING_MARKER.test(trimmed);
        if (listItem && !(blockIndent && listMarker && (HEADING_MARKER.test(content) || EMPTY_HEADING.test(content)))) {
          paragraphQuoteDepth = quoteDepth;
        }
        lines.push(content);
        continue nextLine;
      }
      const lazyContinuation = paragraphQuoteDepth !== undefined && paragraphQuoteDepth > quoteDepth;
      if (lazyContinuation) {
        lines.push(trimmed);
        continue nextLine;
      }
      if (quoteDepth > 0) {
        flush();
        listItem = true;
      } else if (lines.length === 0) listItem = items.length > 0;
      paragraphQuoteDepth = quoteDepth;
      lines.push(trimmed);
      break;
    }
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
  if (lower === "no" && /[\d#]/.test(following)) return "continue";
  if (lower === "no") return /\p{Lu}/u.test(following) ? "ambiguous" : "split";
  if (LEADING_ABBREVIATIONS.has(lower)) return "continue";
  const abbreviated = CLOSING_ABBREVIATIONS.has(lower) || INITIALISM.test(token) || /^\p{Lu}$/u.test(token);
  if (!abbreviated) return "split";
  return /\p{Lu}/u.test(following) ? "ambiguous" : "continue";
}

function codeSpanAt(text: string, open: number, unmatchedRuns: Set<number>): { next: number; closed: boolean } {
  let after = open;
  while (after < text.length && text[after] === "`") after++;
  const size = after - open;
  if (unmatchedRuns.has(size)) return { next: after, closed: false };
  const delimiter = "`".repeat(size);
  let search = after;
  for (;;) {
    const found = text.indexOf(delimiter, search);
    if (found < 0) {
      unmatchedRuns.add(size);
      return { next: after, closed: false };
    }
    let end = found + size;
    if (text[end] !== "`") return { next: end, closed: true };
    while (end < text.length && text[end] === "`") end++;
    search = end;
  }
}

function maskInlineCode(text: string): string {
  const unmatchedRuns = new Set<number>();
  let masked = "";
  let from = 0;
  for (let at = text.indexOf("`"); at >= 0; at = text.indexOf("`", from)) {
    if (text[at - 1] === "\\") {
      masked += text.slice(from, at - 1) + "'";
      from = at + 1;
      continue;
    }
    const span = codeSpanAt(text, at, unmatchedRuns);
    masked += text.slice(from, at) + (span.closed ? " code " : text.slice(at, span.next));
    from = span.next;
  }
  return masked + text.slice(from);
}

function splitSentences(block: string): Sentence[] {
  const sentences: Sentence[] = [];
  const n = block.length;
  let start = 0;
  let i = 0;
  let uncertainStart = false;
  const unmatchedRuns = new Set<number>();
  while (i < n) {
    if (block[i] === "`") {
      i = block[i - 1] === "\\" ? i + 1 : codeSpanAt(block, i, unmatchedRuns).next;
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
    sentences.push({ text: block.slice(start, end).trim(), terminator, uncertainStart });
    uncertainStart = boundary === "ambiguous";
    start = next;
    i = next;
  }
  const rest = block.slice(start).trim();
  if (rest) sentences.push({ text: rest, terminator: null, uncertainStart });
  return sentences;
}

function countOf(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) count++;
  return count;
}

function bracketsPaired(text: string): boolean {
  const open: string[] = [];
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    const top = open[open.length - 1];
    if (ch === "[" && text[i + 1] === "[") {
      open.push("[[");
      i++;
    } else if (ch === "(" || ch === "[") {
      open.push(ch);
    } else if (ch === "]" && top === "[[" && text[i + 1] === "]") {
      open.pop();
      i++;
    } else if (ch === "]" && top === "[[") {
      open[open.length - 1] = "[label";
    } else if (ch === "]" && top === "[label") {
      if (text[i + 1] !== "(") return false;
      open.pop();
    } else if (ch === "]" && open.pop() !== "[") {
      return false;
    } else if (ch === ")" && open.pop() !== "(") {
      return false;
    }
  }
  return open.length === 0;
}

export function isUsableLesson(content: string): boolean {
  const text = content.trim();
  if (text.length < LESSON_MIN_LENGTH || text.length > LESSON_MAX_LENGTH) return false;
  if (text.split(/\s+/).length < LESSON_MIN_WORDS) return false;
  const prose = maskInlineCode(text);
  if (QUESTION_END.test(prose)) return false;
  if (countOf(prose, "**") % 2 !== 0) return false;
  if (prose.includes("`")) return false;
  if (!bracketsPaired(prose)) return false;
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
      if (sentence.uncertainStart && !LESSON_START.test(sentence.text)) continue;
      if (sentence.text.length > LESSON_MAX_LENGTH * 2) continue;
      const candidate = sentence.text.replace(/\s+/g, " ");
      if (LESSON_TRIGGER.test(maskInlineCode(candidate)) && isUsableLesson(candidate)) lessons.push(candidate);
    }
  }
  return lessons;
}

