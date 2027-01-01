type Condition = ((stem: string) => boolean) | null;
type Rule = [suffix: string, replacement: string, condition: Condition];

const IRREGULAR: Record<string, string> = {
  skies: "sky", sky: "sky", dying: "die", lying: "lie", tying: "tie", news: "news",
  innings: "inning", inning: "inning", outings: "outing", outing: "outing",
  cannings: "canning", canning: "canning", howe: "howe", proceed: "proceed", exceed: "exceed", succeed: "succeed",
};

function consonant(word: string, i: number): boolean {
  // Consecutive y's alternate, starting with a consonant at word start.
  let start = i;
  while (start > 0 && word[start] === "y") start--;
  const first = !"aeiou".includes(word[start]);
  return (i - start) % 2 === 0 ? first : !first;
}

function measure(stem: string): number {
  let result = 0, lastConsonant = false;
  for (let i = 0; i < stem.length; i++) {
    const letter = stem[i];
    const current: boolean = letter === "y" ? !lastConsonant : !"aeiou".includes(letter);
    if (i > 0 && current && !lastConsonant) result++;
    lastConsonant = current;
  }
  return result;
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

// Only rules ending in the current letter can match. Keep suffix precedence
// within each group, including when a longer suffix fails its condition.
function byEnding(rules: Rule[]) {
  const buckets = new Map<string, Rule[]>();
  for (const rule of rules) {
    const last = rule[0].slice(-1);
    const group = buckets.get(last);
    if (group) group.push(rule);
    else buckets.set(last, [rule]);
  }
  return (word: string) => {
    const group = buckets.get(word[word.length - 1]);
    return group ? applyRules(word, group) : word;
  };
}

const step1aRules: Rule[] = [["sses", "ss", null], ["ies", "i", null], ["ss", "ss", null], ["s", "", null]];

function step1a(word: string): string {
  if (word.endsWith("ies") && word.length === 4) return strip(word, "ies") + "ie";
  return applyRules(word, step1aRules);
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

const step1cRules: Rule[] = [["y", "i", (stem) => stem.length > 1 && consonant(stem, stem.length - 1)]];

function step1c(word: string): string {
  return applyRules(word, step1cRules);
}

const applyStep2 = byEnding([
  ["ational", "ate", positive], ["tional", "tion", positive], ["enci", "ence", positive], ["anci", "ance", positive],
  ["izer", "ize", positive], ["bli", "ble", positive], ["alli", "al", positive], ["entli", "ent", positive],
  ["eli", "e", positive], ["ousli", "ous", positive], ["ization", "ize", positive], ["ation", "ate", positive],
  ["ator", "ate", positive], ["alism", "al", positive], ["iveness", "ive", positive], ["fulness", "ful", positive],
  ["ousness", "ous", positive], ["aliti", "al", positive], ["iviti", "ive", positive], ["biliti", "ble", positive],
  ["fulli", "ful", positive], ["logi", "log", (stem) => positive(stem + "l")],
]);

function step2(word: string): string {
  if (word.endsWith("alli") && positive(strip(word, "alli"))) return step2(strip(word, "alli") + "al");
  return applyStep2(word);
}

const step3 = byEnding([
  ["icate", "ic", positive], ["ative", "", positive], ["alize", "al", positive], ["iciti", "ic", positive],
  ["ical", "ic", positive], ["ful", "", positive], ["ness", "", positive],
]);

const step4 = byEnding([
  ["al", "", aboveOne], ["ance", "", aboveOne], ["ence", "", aboveOne], ["er", "", aboveOne], ["ic", "", aboveOne],
  ["able", "", aboveOne], ["ible", "", aboveOne], ["ant", "", aboveOne], ["ement", "", aboveOne], ["ment", "", aboveOne],
  ["ent", "", aboveOne], ["ion", "", (stem) => aboveOne(stem) && "st".includes(stem[stem.length - 1] ?? "_")],
  ["ou", "", aboveOne], ["ism", "", aboveOne], ["ate", "", aboveOne], ["iti", "", aboveOne], ["ous", "", aboveOne],
  ["ive", "", aboveOne], ["ize", "", aboveOne],
]);

function step5a(word: string): string {
  if (!word.endsWith("e")) return word;
  const stem = strip(word, "e");
  const m = measure(stem);
  return m > 1 || (m === 1 && !endsCvc(stem)) ? stem : word;
}

function step5b(word: string): string {
  return word.endsWith("ll") && aboveOne(word.slice(0, -1)) ? word.slice(0, -1) : word;
}

export function porterStem(input: string): string {
  const word = input.toLowerCase();
  if (Object.hasOwn(IRREGULAR, word)) return IRREGULAR[word];
  if (word.length <= 2) return word;
  return step5b(step5a(step4(step3(step2(step1c(step1b(step1a(word))))))));
}
