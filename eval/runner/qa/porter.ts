type Condition = ((stem: string) => boolean) | null;
type Rule = [suffix: string, replacement: string, condition: Condition];

const IRREGULAR: Record<string, string> = {
  skies: "sky", sky: "sky", dying: "die", lying: "lie", tying: "tie", news: "news",
  innings: "inning", inning: "inning", outings: "outing", outing: "outing",
  cannings: "canning", canning: "canning", howe: "howe", proceed: "proceed", exceed: "exceed", succeed: "succeed",
};

function consonant(word: string, i: number): boolean {
  const c = word[i];
  if ("aeiou".includes(c)) return false;
  if (c === "y") return i === 0 ? true : !consonant(word, i - 1);
  return true;
}

function measure(stem: string): number {
  let pattern = "";
  for (let i = 0; i < stem.length; i++) pattern += consonant(stem, i) ? "c" : "v";
  return pattern.split("vc").length - 1;
}

const positive = (stem: string) => measure(stem) > 0;
const aboveOne = (stem: string) => measure(stem) > 1;

function hasVowel(stem: string): boolean {
  for (let i = 0; i < stem.length; i++) if (!consonant(stem, i)) return true;
  return false;
}

function endsDouble(word: string): boolean {
  const n = word.length;
  return n >= 2 && word[n - 1] === word[n - 2] && consonant(word, n - 1);
}

function endsCvc(word: string): boolean {
  const n = word.length;
  return (n >= 3 && consonant(word, n - 3) && !consonant(word, n - 2) && consonant(word, n - 1) && !"wxy".includes(word[n - 1])) ||
    (n === 2 && !consonant(word, 0) && consonant(word, 1));
}

const strip = (word: string, suffix: string) => suffix ? word.slice(0, -suffix.length) : word;

function applyRules(word: string, rules: Rule[]): string {
  for (const [suffix, replacement, condition] of rules) {
    if (suffix === "*d" && endsDouble(word)) {
      const stem = word.slice(0, -2);
      return !condition || condition(stem) ? stem + replacement : word;
    }
    if (word.endsWith(suffix)) {
      const stem = strip(word, suffix);
      return !condition || condition(stem) ? stem + replacement : word;
    }
  }
  return word;
}

function step1a(word: string): string {
  if (word.endsWith("ies") && word.length === 4) return strip(word, "ies") + "ie";
  return applyRules(word, [["sses", "ss", null], ["ies", "i", null], ["ss", "ss", null], ["s", "", null]]);
}

function step1b(word: string): string {
  if (word.endsWith("ied")) return strip(word, "ied") + (word.length === 4 ? "ie" : "i");
  if (word.endsWith("eed")) {
    const stem = strip(word, "eed");
    return measure(stem) > 0 ? stem + "ee" : word;
  }
  let intermediate: string | null = null;
  for (const suffix of ["ed", "ing"]) {
    if (word.endsWith(suffix) && hasVowel(strip(word, suffix))) {
      intermediate = strip(word, suffix);
      break;
    }
  }
  if (intermediate === null) return word;
  const last = intermediate[intermediate.length - 1];
  return applyRules(intermediate, [
    ["at", "ate", null], ["bl", "ble", null], ["iz", "ize", null],
    ["*d", last, () => !"lsz".includes(last)],
    ["", "e", (stem) => measure(stem) === 1 && endsCvc(stem)],
  ]);
}

function step1c(word: string): string {
  return applyRules(word, [["y", "i", (stem) => stem.length > 1 && consonant(stem, stem.length - 1)]]);
}

function step2(word: string): string {
  if (word.endsWith("alli") && positive(strip(word, "alli"))) return step2(strip(word, "alli") + "al");
  return applyRules(word, [
    ["ational", "ate", positive], ["tional", "tion", positive], ["enci", "ence", positive], ["anci", "ance", positive],
    ["izer", "ize", positive], ["bli", "ble", positive], ["alli", "al", positive], ["entli", "ent", positive],
    ["eli", "e", positive], ["ousli", "ous", positive], ["ization", "ize", positive], ["ation", "ate", positive],
    ["ator", "ate", positive], ["alism", "al", positive], ["iveness", "ive", positive], ["fulness", "ful", positive],
    ["ousness", "ous", positive], ["aliti", "al", positive], ["iviti", "ive", positive], ["biliti", "ble", positive],
    ["fulli", "ful", positive], ["logi", "log", () => positive(word.slice(0, -3))],
  ]);
}

function step3(word: string): string {
  return applyRules(word, [
    ["icate", "ic", positive], ["ative", "", positive], ["alize", "al", positive], ["iciti", "ic", positive],
    ["ical", "ic", positive], ["ful", "", positive], ["ness", "", positive],
  ]);
}

function step4(word: string): string {
  return applyRules(word, [
    ["al", "", aboveOne], ["ance", "", aboveOne], ["ence", "", aboveOne], ["er", "", aboveOne], ["ic", "", aboveOne],
    ["able", "", aboveOne], ["ible", "", aboveOne], ["ant", "", aboveOne], ["ement", "", aboveOne], ["ment", "", aboveOne],
    ["ent", "", aboveOne], ["ion", "", (stem) => aboveOne(stem) && "st".includes(stem[stem.length - 1] ?? "_")],
    ["ou", "", aboveOne], ["ism", "", aboveOne], ["ate", "", aboveOne], ["iti", "", aboveOne], ["ous", "", aboveOne],
    ["ive", "", aboveOne], ["ize", "", aboveOne],
  ]);
}

function step5a(word: string): string {
  if (!word.endsWith("e")) return word;
  const stem = strip(word, "e");
  const m = measure(stem);
  return m > 1 || (m === 1 && !endsCvc(stem)) ? stem : word;
}

function step5b(word: string): string {
  return applyRules(word, [["ll", "l", () => measure(word.slice(0, -1)) > 1]]);
}

export function porterStem(input: string): string {
  const word = input.toLowerCase();
  if (Object.hasOwn(IRREGULAR, word)) return IRREGULAR[word];
  if (word.length <= 2) return word;
  return step5b(step5a(step4(step3(step2(step1c(step1b(step1a(word))))))));
}
