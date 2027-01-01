const MEANING_WORDS = new Set(["not", "no", "never", "none", "neither", "nor", "without", "cannot", "except", "unless", "only"]);

export function factWords(text: string): string[] {
  return text.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);
}

function changesMeaning(word: string): boolean {
  return /\p{N}/u.test(word) || MEANING_WORDS.has(word) || word.endsWith("n't");
}

export function isRestatement(a: string, b: string): boolean {
  const wordsA = factWords(a);
  const wordsB = factWords(b);
  const [short, long] = wordsA.length <= wordsB.length ? [wordsA, wordsB] : [wordsB, wordsA];
  let matched = 0;
  const added: string[] = [];
  for (const word of long) {
    if (matched < short.length && word === short[matched]) matched++;
    else added.push(word);
  }
  return matched === short.length && !added.some(changesMeaning);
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
