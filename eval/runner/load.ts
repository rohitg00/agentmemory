import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Question, Session, Turn } from "./types.js";

const nonempty = z.string().trim().min(1);
const turnSchema = z.object({ role: nonempty, content: z.string() });
const rawRow = z.object({
  question_id: nonempty,
  question_type: nonempty,
  question: nonempty,
  answer: z.union([z.string(), z.number()]).optional(),
  question_date: nonempty.optional(),
  answer_session_ids: z.array(nonempty),
  haystack_session_ids: z.array(nonempty),
  haystack_dates: z.array(nonempty).optional(),
  haystack_sessions: z.array(z.array(turnSchema)),
});
const labeledRow = rawRow.extend({
  haystack_sessions: z.array(z.array(turnSchema.extend({ has_answer: z.boolean().optional() }))),
});

export function opaqueSessionId(namespace: string, id: string): string {
  return "session_" + createHash("sha256").update(JSON.stringify([namespace, id])).digest("hex").slice(0, 24);
}

const questionSchema = z.object({
  id: nonempty, type: nonempty, question: nonempty, answer: z.string().optional(),
  timestamp: nonempty.optional(), answerability: z.enum(["answerable", "unanswerable"]).default("answerable"),
  goldSessionIds: z.array(nonempty), coalescedSources: z.number().int().nonnegative().optional(),
  haystack: z.array(z.object({ id: nonempty, content: z.string(), timestamp: nonempty.optional(),
    additionalTimestamps: z.array(nonempty).optional(),
    turns: z.array(turnSchema).optional() })).min(1),
});

export function validateQuestion(input: Question): Question {
  const q = questionSchema.parse(input);
  if (q.answerability === "answerable" && !q.goldSessionIds.length) {
    throw new Error("Answerable question has no gold sessions: " + q.id);
  }
  if (q.answerability === "unanswerable" && q.goldSessionIds.length) {
    throw new Error("Unanswerable question must not have gold sessions: " + q.id);
  }
  if (new Set(q.goldSessionIds).size !== q.goldSessionIds.length) throw new Error("Duplicate gold session in " + q.id);
  const sessions = new Set(q.haystack.map((session) => session.id));
  if (sessions.size !== q.haystack.length) throw new Error("Duplicate session ID in " + q.id);
  if (q.goldSessionIds.some((id) => !sessions.has(id))) throw new Error("Gold session is absent from haystack in " + q.id);
  return q;
}

export function isolateQuestion(input: Question): Question {
  const q = validateQuestion(input);
  const mapping = new Map(q.haystack.map((s) => [s.id, opaqueSessionId(q.id, s.id)]));
  return {
    ...q,
    goldSessionIds: [...new Set(q.goldSessionIds)].map((id) => mapping.get(id)!),
    haystack: q.haystack.map((s) => ({ id: mapping.get(s.id)!, content: s.content, timestamp: s.timestamp,
      ...(s.additionalTimestamps ? { additionalTimestamps: s.additionalTimestamps } : {}),
      ...(s.turns ? { turns: s.turns } : {}) })),
  };
}

function coalesceRepeatedSources(sessions: Session[]): Session[] {
  const sources = new Map<string, { session: Session; dates: Set<string> }>();
  for (const session of sessions) {
    const existing = sources.get(session.id);
    if (existing && existing.session.content !== session.content) {
      throw new Error("Conflicting transcripts for repeated session ID");
    }
    const source = existing ?? { session, dates: new Set<string>() };
    if (session.timestamp) source.dates.add(session.timestamp);
    sources.set(session.id, source);
  }
  return [...sources.values()].map(({ session, dates }) => ({
    ...session,
    ...(dates.size > 1 ? { additionalTimestamps: [...dates].slice(1) } : {}),
    content: [...dates].slice(1).map((date) => "[Additional source session date: " + date + "]\n").join("") + session.content,
  }));
}

// Split only at top-level commas to avoid a decoded copy of the full dataset.
// UTF-8 multibyte sequences cannot contain an ASCII delimiter.
function readRows(path: string, schema: typeof rawRow | typeof labeledRow,
  accept: (row: z.infer<typeof labeledRow>) => void) {
  const bytes = readFileSync(path);
  const at = (i: number) => String.fromCharCode(bytes[i]);
  const whole = () => z.array(schema).parse(JSON.parse(bytes.toString("utf8")));
  function read(start: number, end: number) {
    try {
      accept(schema.parse(JSON.parse(bytes.toString("utf8", start, end))));
    } catch (error) {
      // Preserve native file offsets and array indices for invalid inputs.
      whole();
      throw error;
    }
  }
  let first = 0, last = bytes.length - 1;
  while (/[ \r\n\t]/.test(at(first))) first++;
  while (/[ \r\n\t]/.test(at(last))) last--;
  if (at(first) !== "[" || at(last) !== "]") return whole().forEach(accept);

  let start = first + 1, depth = 0;
  for (let i = start; i < last; i++) {
    const char = at(i);
    if (char === '"') {
      // A quote closes the string after an even run of backslashes.
      while (i < last) {
        i = bytes.indexOf('"', i + 1);
        if (i < 0) return whole().forEach(accept);
        let begin = i;
        while (at(begin - 1) === "\\") begin--;
        if ((i - begin) % 2 === 0) break;
      }
    } else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") depth--;
    else if (char === "," && depth === 0) {
      read(start, i);
      start = i + 1;
    }
  }
  if (start === first + 1) return whole().forEach(accept);
  read(start, last);
}

const beyondLatin1 = /[\u0100-\uffff]/;

function transcript(source: Turn[]) {
  // Slice from the rendered transcript so V8 can share its storage with long turns.
  const lines = source.map(t => "[" + t.role + "] " + t.content);
  const separator = "\n\n";
  const content = lines.join(separator);
  const wide = beyondLatin1.test(content);
  let offset = 0;
  const turns = source.map((turn, i) => {
    const end = offset + lines[i].length;
    offset = end + separator.length;
    // A slice inherits the transcript's string width. Keep single-byte turns
    // compact in mixed transcripts so scanning them stays fast.
    const text = wide && !beyondLatin1.test(turn.content)
      ? turn.content : content.slice(end - turn.content.length, end);
    return { role: turn.role, content: text };
  });
  return { content, turns };
}

export function loadLongMemEval(path: string, limit?: number, markedTurns?: Map<string, Set<string>>): Question[] {
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) throw new Error("limit must be positive");
  const schema = markedTurns ? labeledRow : rawRow;
  const pending = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const questions: Question[] = [];
  readRows(path, schema, (r) => {
    if (seen.has(r.question_id)) throw new Error("Duplicate question ID: " + r.question_id);
    seen.add(r.question_id);
    if (r.haystack_session_ids.length !== r.haystack_sessions.length ||
        (r.haystack_dates && r.haystack_dates.length !== r.haystack_sessions.length)) {
      throw new Error("LongMemEval row " + r.question_id + ": session/date length mismatch");
    }
    const unanswerable = r.question_id.endsWith("_abs");
    // Keep evaluation labels out of the sessions sent to indexes and readers.
    if (markedTurns && !unanswerable) {
      const labels = new Set<string>();
      r.haystack_sessions.forEach((turns, i) => {
        const sessionId = opaqueSessionId(r.question_id, r.haystack_session_ids[i]);
        turns.forEach((turn, index) => {
          if ("has_answer" in turn && turn.has_answer === true) labels.add(sessionId + ":" + index);
        });
      });
      pending.set(r.question_id, labels);
    }
    if (!unanswerable && r.answer_session_ids.length === 0) {
      throw new Error("Answerable question has no gold sessions: " + r.question_id);
    }
    const haystack: Session[] = r.haystack_session_ids.map((id, i) => ({
      id,
      timestamp: r.haystack_dates?.[i],
      ...transcript(r.haystack_sessions[i]),
    }));
    const normalized = coalesceRepeatedSources(haystack);
    const question = isolateQuestion({
      id: r.question_id,
      type: r.question_type,
      question: r.question,
      answer: r.answer === undefined ? undefined : String(r.answer),
      timestamp: r.question_date,
      answerability: unanswerable ? "unanswerable" : "answerable",
      goldSessionIds: unanswerable ? [] : r.answer_session_ids,
      haystack: normalized,
      coalescedSources: haystack.length - normalized.length,
    });
    if (limit === undefined || questions.length < limit) questions.push(question);
  });
  if (markedTurns) for (const [id, labels] of pending) markedTurns.set(id, labels);
  return questions;
}

export function stratifySample(questions: Question[], perType: number): Question[] {
  if (!Number.isInteger(perType) || perType <= 0) throw new Error("perType must be positive");
  const buckets: Record<string, Question[]> = {};
  for (const q of questions) (buckets[q.type] ??= []).push(q);
  return Object.keys(buckets).sort().flatMap((type) => buckets[type].slice(0, perType));
}
