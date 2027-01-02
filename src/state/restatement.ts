const MEANING_WORDS = new Set(["not", "no", "never", "none", "neither", "nor", "without", "cannot", "except", "unless", "only"]);

export function factWords(text: string): string[] {
  return text.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);
}

function changesMeaning(word: string): boolean {
  return /\p{N}/u.test(word) || MEANING_WORDS.has(word) || word.endsWith("n't");
}

const TAG_NOTATION = /(?<![\p{L}\p{N}_])(?!(?<=\b[A-Za-z]\s+)<[A-Za-z]>\s*[A-Za-z]\b)(<\/?[A-Za-z][\w.:-]*\s*\/?>)/gu;

function restatementParts(text: string): string[] {
  return text
    .normalize("NFC")
    .replace(/&(?:amp;)?(lt|gt);/g, (_, direction) => direction === "lt" ? "<" : ">")
    .replace(/≥/g, ">=")
    .replace(/≤/g, "<=")
    .replace(/≠/g, "!=")
    .split(TAG_NOTATION);
}

export function normalizeRestatementText(text: string): string {
  return restatementParts(text).map((part, i) => i % 2 ? ` ${part.replace(/[</>]/g, "").trim()} ` : part).join("");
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
