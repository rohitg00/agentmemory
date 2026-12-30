import { bm25Adapter } from "../adapters/bm25.js";
import { dot } from "../adapters/evidence-local.js";
import type { Session } from "../types.js";
import { similarity, type Vectors } from "./compact-vectors.js";

function standardize(values: number[]) {
  // A missing speaker contributes no signal and should not lower a lexical match.
  const known = values.filter(Number.isFinite);
  if (!known.length) return values.map(() => 0);
  const mean = known.reduce((sum, v) => sum + v, 0) / known.length;
  const variance = known.reduce((sum, v) => sum + (v - mean) ** 2, 0) / known.length;
  const scale = variance > 1e-12 ? 1 / Math.sqrt(variance) : 0;
  return values.map(v => Number.isFinite(v) ? (v - mean) * scale : 0);
}

interface Match {
  sessionId: string;
  score: number;
  opener?: Float32Array;
}

// Reward follow-ups that resemble the leaders more than the surrounding conversations.
// Exclude self-matches and keep the first result as the anchor for the second pass.
function rerank(matches: Match[], sessions: Map<string, Session>, target?: number) {
  const pool = matches.slice(0, 20);
  const leaders = 5;
  if (pool.length <= leaders || pool[leaders - 1].score === pool[leaders].score ||
      pool.at(-1)?.score === matches[pool.length]?.score) return;
  if (target !== undefined) {
    if (!pool.every(m => m.opener)) return;
    promoteRelated(pool, sessions, target);
  }
  const vectors: Float32Array[] = [];
  for (const match of pool) {
    if (!match.opener) return;
    vectors.push(match.opener);
  }
  const all = new Float32Array(vectors[0].length);
  const top = new Float32Array(all.length);
  for (let i = 0; i < vectors.length; i++) {
    const vector = vectors[i];
    for (let j = 0; j < vector.length; j++) all[j] += vector[j];
    if (i === leaders - 1) top.set(all);
  }
  const support = standardize(vectors.map((v, i) => {
    let self = 0, leadersSum = 0, allSum = 0;
    for (let j = 0; j < v.length; j++) {
      self += v[j] * v[j];
      leadersSum += v[j] * top[j];
      allSum += v[j] * all[j];
    }
    const near = i < leaders ? (leadersSum - self) / (leaders - 1) : leadersSum / leaders;
    return near - (allSum - self) / (pool.length - 1);
  }));
  for (let i = 1; i < pool.length; i++) pool[i].score += support[i];
  pool[0].score = Math.max(...pool.map(m => m.score));
  matches.sort((a, b) => b.score - a.score);
}

const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function calendarDate(timestamp?: string) {
  // Use the recorded day, independent of the machine's time zone.
  const match = /^(\d{4})([/-])(\d{2})\2(\d{2})(?:$|T|\s)/.exec(timestamp ?? "");
  if (!match) return;
  const date = new Date(Date.UTC(+match[1], +match[3] - 1, +match[4]));
  if (date.getUTCFullYear() === +match[1] && date.getUTCMonth() === +match[3] - 1 &&
      date.getUTCDate() === +match[4]) return date;
}

const dayMs = 86_400_000;
const smallNumbers = "zero one two three four five six seven eight nine ten eleven twelve".split(" ");

const month = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const ordinal = String.raw`\d{1,2}(?:st|nd|rd|th)?`;
const namedDate = new RegExp(String.raw`\b(?:(?:${month})\.?\s+${ordinal}|${ordinal}\s+(?:of\s+)?(?:${month}))\b`, "i");

const measure = /^-?(?:cups?|tbsps?|tsps?|(?:tea|table)spoons?|ounces?|oz|pounds?|lbs?|inch(?:es)?|miles?|hours?|days?|weeks?|months?|years?)\b/;
const metricUnit = /^-?(?:(?:kilo|milli)?grams?|[km]?g|(?:milli)?lit(?:er|re)s?|ml)\b/;
const portion = /^(?:of|(?:an? )?(?:stick|loaf|slice|bag|bottle|bar|box|gallon|pint|quart)s?|cans? of|in (?:the |a |my |our |this )?recipe)\b/;
const dateSuffix = /^(?:[.,;?!)]|\d{1,2}:|(?:at|by|before|after|around|during|because|instead|when|near|in)\b)/;

function mentionsShortDate(text: string) {
  // A preposition or unit can apply to the whole list, as in
  // "on 2/25 and 2/26" or "on 1/2 or 3/4 cup".
  const groups = /\b(?:(on|and|or) )?(\d{1,2}[-/]\d{1,2}\b(?: (?:and|or) \d{1,2}[-/]\d{1,2}\b)*)/g;
  for (const group of text.matchAll(groups)) {
    const [phrase, cue, numbers] = group;
    if (!cue) continue;
    const tail = text.slice(group.index + phrase.length).trimStart();
    if (measure.test(tail) || metricUnit.test(tail) || portion.test(tail)) continue;
    if (cue !== "on" && tail && !dateSuffix.test(tail)) continue;
    for (const token of numbers.split(/ (?:and|or) /)) {
      const [a, b] = token.split(/[-/]/).map(Number);
      if (a && b && Math.min(a, b) <= 12 && Math.max(a, b) <= 31) return true;
    }
  }
  return false;
}

function mentionsAnotherDate(text: string) {
  return /\b(?:ago|yesterday|today|tonight|tomorrow|day (?:before|after))\b/.test(text) ||
    /\b(?:last|next|this|past|previous|following)\s+(?:morning|afternoon|evening|night|day|week(?:end)?|month|year)\b/.test(text) ||
    /\b(?:hours?|days?|weeks?|months?|years?)\s+(?:earlier|later|prior|before|after)\b/.test(text) ||
    /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/.test(text) ||
    /\b\d{1,4}[-/]\d{1,2}[-/]\d{1,4}\b/.test(text) ||
    namedDate.test(text) || mentionsShortDate(text);
}

// "By" can mark a deadline even after "drop" or "stop". A possessive
// alone can describe a measurement, so require a local visitor or place cue.
const visitors = new Set((
  "family friend guest visitor parent mother father mom mum dad brother sister son daughter child children kid " +
  "cousin aunt uncle grandparent grandma grandpa wife wives husband partner neighbor neighbour roommate coworker " +
  "colleague classmate teammate boss manager doctor nurse teacher guide courier plumber client"
).split(" "));

function asksAboutVisit(before: string) {
  const visit = /\b(?:stop(?:ped|ping)?|drop(?:ped|ping)?|swing|swung|come|came) by$/i.exec(before);
  if (!visit) return false;
  const words = before.slice(0, visit.index).trimEnd().split(" ");
  while (/^(?:also|ever|even|just|still|again|already|always|[a-z]+ly)$/.test(words.at(-1) ?? "")) {
    if (/^(?:my|your|our|their|his|her|the|did|where)$/i.test(words.at(-2) ?? "")) break;
    words.pop();
  }
  const lead = words.join(" ");
  if (/\b(?:had|has|have)(?: \S+)?$/i.test(lead)) return false;
  if (/\b(?:who(?: else)?|i|we|you|they|he|she|anyone|someone)$/i.test(lead)) return true;
  const subject = words.at(-1)?.toLowerCase() ?? "";
  if (visitors.has(subject) || visitors.has(subject.replace(/s$/, ""))) {
    return /\b(?:did|where|which of) (?:my|your|our|their|his|her|the)(?: [\p{L}'’-]+){1,3}$/iu.test(lead);
  }
  if (/\b(?:where did|(?:what|which|whose)(?: [\p{L}'’-]+){1,4} did) (?!it\b)[\p{L}'’-]+$/iu.test(lead)) return true;
  return /\b(?:[Dd]id|[Ww]here) (?!(?:The|My|Your|Our|Their|His|Her|It)\b)\p{Lu}[\p{L}'’-]*(?: (?:and )?\p{Lu}[\p{L}'’-]*){0,3}$/u.test(lead);
}

function relativeDay(question: string, timestamp?: string) {
  if (!timestamp || !/\b(?:ago|yesterday)\b/i.test(question)) return;
  const date = calendarDate(timestamp);
  if (!date) return;
  const offset = /\byesterday\b|(?:^|\s)([a-z]+|\d+)\s+(day|week)s?\s+ago\b/i.exec(question);
  if (!offset) return;

  // Only an exact day can seed a match. Reject other time references, ranges,
  // qualifiers and compound numbers rather than interpreting their suffix.
  const lead = question.slice(0, offset.index).trimEnd().replace(/\s+/g, " ");
  const before = lead.toLowerCase();
  const after = question.slice(offset.index + offset[0].length).toLowerCase().replace(/\s+/g, " ");
  if (mentionsAnotherDate(before + " " + after)) return;
  if (/\b(?:before|after|since|until|till|through|within|than|as of|and|or)$/.test(before)) return;
  if (/\bby$/.test(before) && !asksAboutVisit(lead)) return;
  if (/^[,\s]+(?:at the (?:earliest|latest)|(?:or|and)\s+(?:so|earlier|later|before|after|since))\b/.test(after)) return;
  const word = offset[1]?.toLowerCase();
  if (!word) return date.getTime() - dayMs;
  if (/[-\u2012-\u2014±~<>≤≥]$/.test(before)) return;
  if (/\b(?:about|around|roughly|approximately|nearly|almost|over|under|at least|at most|at minimum|at maximum)$/.test(before)) return;
  const prev = before.replace(/ to$/, "").split(" ").at(-1) ?? "";
  if (smallNumbers.includes(prev) ||
      /^(?:\d+|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|hours?|days?|weeks?|months?|years?)$/.test(prev)) return;
  const amount = word === "a" ? 1 : Number(word) || smallNumbers.indexOf(word);
  if (!Number.isSafeInteger(amount) || amount <= 0) return;
  return date.getTime() - amount * (/week/i.test(offset[2]) ? 7 : 1) * dayMs;
}

// The question can name a day when a related event was discussed. Compare
// openers across days, so a busy date alone cannot promote unrelated sessions.
function promoteRelated(pool: Match[], sessions: Map<string, Session>, target: number) {
  const days = pool.map(m => {
    const session = sessions.get(m.sessionId);
    let day = calendarDate(session?.timestamp)?.getTime();
    for (const extra of session?.additionalTimestamps ?? []) {
      if (day === target) break;
      day = calendarDate(extra)?.getTime() ?? day;
    }
    return day;
  });
  const pairs: [number, number][] = [];
  const scores: number[] = [];
  for (const [i, a] of pool.entries()) {
    if (days[i] !== target || !a.opener) continue;
    for (const [j, b] of pool.entries()) {
      if (!b.opener || days[j] === undefined || days[j] === target) continue;
      pairs.push([i, j]);
      scores.push(dot(a.opener, b.opener));
    }
  }
  // Require a spread of alternatives and a match at least two standard
  // deviations above the mean. Repeated matches do not stack.
  if (pairs.length < 8) return;
  const support = standardize(scores);
  const boost = new Float64Array(pool.length);
  for (const [p, [i, j]] of pairs.entries()) {
    if (support[p] < 2 || scores[p] <= 0) continue;
    boost[i] = Math.max(boost[i], support[p]);
    boost[j] = Math.max(boost[j], support[p]);
  }
  for (let i = 1; i < pool.length; i++) pool[i].score = Math.min(pool[0].score, pool[i].score + boost[i]);
  pool.sort((a, b) => b.score - a.score);
}

function rankTimeline(question: string, hits: Match[], sessions: Map<string, Session>) {
  const order = /\b(?:(?:what|which|the) order (?:of|did|was|were)|in (?:what|which) order|sequence of|chronolog(?:y|ical(?:ly)?)|from (?:earliest|latest)|(?:happened|came) (?:first|last|before|after))\b/i.test(question);
  const named = question.match(/\b(?:on|this|last|past|that)\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i);
  if ((!order && !named) || hits.length <= 5 || hits[4].score === hits[5].score) return;
  if (hits.length > 10 && hits[9].score === hits[10].score) return;
  const pool = hits.slice(0, 10);
  const dates = pool.map(hit => calendarDate(sessions.get(hit.sessionId)?.timestamp));
  const leaders = new Set(dates.slice(0, 5).flatMap(d => d ? [d.getTime()] : []));
  if (leaders.size < 2) return;
  // One date can describe several related messages. Only trust a weekday
  // when independent days among the leading results corroborate it.
  const weekday = named && question.match(/\b\w+day\b/gi)?.length === 1 ? weekdays.indexOf(named[1].toLowerCase()) : -1;
  const support = weekday < 0 ? 0 : [...leaders].filter(t => new Date(t).getUTCDay() === weekday).length;
  if (!order && support < 3) return;
  const prior = new Map<number, number>();
  const floor = pool.at(-1)!.score;
  for (const [i, date] of dates.entries()) {
    if (!date) continue;
    const day = date.getTime();
    const seen = prior.get(day) ?? 0;
    prior.set(day, seen + 1);
    if (!i) continue;
    const boost = support >= 3 && date.getUTCDay() === weekday ? support : 0;
    // Keep two sessions per day at full weight when reconstructing a sequence.
    const penalty = order ? Math.max(0, seen - 1) : 0;
    pool[i].score = Math.max(floor, Math.min(pool[0].score, pool[i].score + boost - penalty));
  }
  pool.sort((a, b) => b.score - a.score);
  hits.splice(0, pool.length, ...pool);
}

function searchable(session: Session) {
  if (!session.turns?.some(t => t.role === "user")) return session;
  // Bound the contribution of generated replies to BM25. The reader still sees the original session.
  const content = session.turns.map(t => t.role === "user" ? t.content : t.content.slice(0, 200)).join("\n\n");
  return { ...session, content };
}

export function contextAdapter(vectors: Vectors): typeof bm25Adapter {
  return {
    name: "agentmemory-session-bge",
    init(sessions) {
      return bm25Adapter.init(sessions.map(searchable));
    },
    async query(question, state, k, timestamp) {
      if (!state.sessions.size || k <= 0) return [];
      const lexical = state.index.search(question, state.sessions.size);
      const words = new Map(lexical.map(r => [r.sessionId, r.score]));
      const score = similarity(vectors, question);
      const rows = [];
      for (const session of state.sessions.values()) {
        const weight = words.get(session.id) ?? 0;
        let best = -Infinity;
        let opener: Float32Array | undefined;
        for (const turn of session.turns ?? []) {
          if (turn.role !== "user") continue;
          best = Math.max(best, score(turn.content));
          opener ??= vectors.get(turn.content);
        }
        if (opener || weight > 0) rows.push({ id: session.id, weight, best, opener });
      }
      if (!rows.length) return [];
      const strongest = rows.reduce((a, b) => a.best >= b.best ? a : b);
      if (!strongest.opener) return lexical.slice(0, k).map(r => ({ sessionId: r.sessionId, score: r.score }));

      // Opening turns give short follow-ups a topic. Tied leaders provide no reliable feedback.
      const topic = rows.some(r => r !== strongest && r.best === strongest.best) ? undefined : strongest.opener;
      const leader = lexical[0]?.score !== lexical[1]?.score ? lexical[0]?.sessionId : undefined;
      const keyword = leader === undefined ? undefined : rows.find(r => r.id === leader)?.opener;
      const signals = rows.map(r => {
        if (!r.opener) return -Infinity;
        if (!topic) return keyword ? dot(r.opener, keyword) : 0;
        if (!keyword || keyword === topic) return dot(r.opener, topic);
        // Read each opener once, keeping both dot products in their original summation order.
        let semantic = 0, keywordScore = 0;
        for (let i = 0; i < r.opener.length; i++) {
          semantic += r.opener[i] * topic[i];
          keywordScore += r.opener[i] * keyword[i];
        }
        return semantic + keywordScore;
      });
      const support = standardize(signals);
      const sparse = standardize(rows.map(r => r.weight));
      const dense = standardize(rows.map(r => r.best));
      const hits = rows.map((r, i) => ({
        sessionId: r.id, score: sparse[i] + dense[i] + support[i], opener: r.opener,
      })).sort((a, b) => b.score - a.score);
      rerank(hits, state.sessions, relativeDay(question, timestamp));
      rankTimeline(question, hits, state.sessions);
      return hits.slice(0, k).map(({ sessionId, score }) => ({ sessionId, score }));
    },
  };
}
