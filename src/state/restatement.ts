const MEANING_WORDS = new Set(["not", "no", "never", "none", "neither", "nor", "without", "cannot", "except", "unless", "only"]);

export function factWords(text: string): string[] {
  return text.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);
}

function changesMeaning(word: string): boolean {
  return /\p{N}/u.test(word) || MEANING_WORDS.has(word) || word.endsWith("n't");
}

const TAG_NOTATION = /(<\/?[A-Za-z][\w.:-]*\s*\/?>)/gu;
const WORD_END = /[\p{L}\p{N}_]$/u;

function tagName(tag: string): string {
  return tag.replace(/[</>]/g, "").trim();
}

function restatementParts(text: string): string[] {
  const parts = text
    .normalize("NFC")
    .replace(/&(?:amp;)?(lt|gt);/g, (_, direction) => direction === "lt" ? "<" : ">")
    .replace(/≥/g, ">=")
    .replace(/≤/g, "<=")
    .replace(/≠/g, "!=")
    .split(TAG_NOTATION);
  const explicitTags = new Set<number>();
  const unmatchedClosings = new Map<string, number>();
  for (let i = parts.length - 2; i > 0; i -= 2) {
    const tag = parts[i];
    const name = tagName(tag).toLowerCase();
    const unmatched = unmatchedClosings.get(name) ?? 0;
    if (tag.startsWith("</")) {
      unmatchedClosings.set(name, unmatched + 1);
      explicitTags.add(i);
    } else if (tag.endsWith("/>")) {
      explicitTags.add(i);
    } else if (unmatched > 0 && !WORD_END.test(parts[i - 1])) {
      unmatchedClosings.set(name, unmatched - 1);
      explicitTags.add(i);
    }
  }

  const result = [parts[0]];
  for (let i = 1; i < parts.length; i += 2) {
    const tag = parts[i];
    const before = parts[i - 1];
    const after = parts[i + 1];
    const chainedComparison = WORD_END.test(before) ||
      (/<[A-Za-z]>/.test(tag) && /\b[A-Za-z]\s+$/.test(before) && /^\s*[A-Za-z]\b/.test(after));
    if (!explicitTags.has(i) && chainedComparison) result[result.length - 1] += tag + after;
    else result.push(tag, after);
  }
  return result;
}

export function normalizeRestatementText(text: string): string {
  return restatementParts(text).map((part, i) => i % 2 ? ` ${tagName(part)} ` : part).join("");
}

type RestatementToken = { text: string; tagForm?: "open" | "close" | "self-closing" };

function restatementTokens(text: string): RestatementToken[] {
  return restatementParts(text).flatMap((part, i): RestatementToken[] => {
    if (i % 2) {
      const tagForm = part.startsWith("</") ? "close" : part.endsWith("/>") ? "self-closing" : "open";
      return factWords(part).map((text) => ({ text, tagForm }));
    }
    return part.split(/(=>|->|===|!==|==|!=|<=|>=|<>|[<>=])/u).flatMap((chunk, j) =>
      (j % 2 === 0 ? factWords(chunk) : chunk === "=>" || chunk === "->" ? [] : [chunk]).map((text) => ({ text })),
    );
  });
}

function matchingTokens(a: RestatementToken, b: RestatementToken): boolean {
  return a.text === b.text && (
    a.tagForm === undefined || b.tagForm === undefined || a.tagForm === b.tagForm
  );
}

export function isRestatement(a: string, b: string): boolean {
  const tokensA = restatementTokens(a);
  const tokensB = restatementTokens(b);
  const [short, long] = tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];
  let matched = 0;
  const added: string[] = [];
  for (const token of long) {
    if (matched < short.length && matchingTokens(token, short[matched])) matched++;
    else added.push(token.text);
  }
  return matched === short.length && !added.some((token) => /[<>=]/u.test(token) || changesMeaning(token));
}

// Jaccard drops short terms and word order. A stored memory can also contain
// case-sensitive identifiers and operators, so keep its original text intact.
function comparableText(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ")
    // A second sequencing marker after "then" is optional in Chinese.
    .replace(/(然[后後])再/gu, "$1");
}

export function canSupersedeMemory(previous: string, next: string): boolean {
  if (previous === next) return true;
  const before = comparableText(previous);
  const after = comparableText(next);
  if (before === after) return true;
  if (!after.startsWith(before + " ")) return false;

  // Prefer a second current fact to guessing what a trailing identifier means.
  const suffix = after.slice(before.length + 1).replace(/\.$/, "");
  if (/^(?:always|now|ok|again|service|library|package|module)$/.test(suffix)) return true;
  if (!/[.!?]$/.test(before) || !/^[A-Z]/.test(suffix)) return false;
  for (const token of suffix.split(" ")) {
    if (!/^[A-Za-z][a-z]{2,}$/.test(token)) return false;
    const word = token.toLowerCase();
    if (changesMeaning(word) || /^(?:when|while|until|before|after|for|with|under|during|but|instead)$/.test(word)) return false;
  }
  return true;
}
