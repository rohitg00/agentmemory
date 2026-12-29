import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import { pythonRows } from "./python-json.js";
import { repositoryRoot } from "../fingerprint.js";
import { beamDate, type BeamChunk } from "./beam-calendar.js";
import type { Turn } from "../types.js";
import { ensureDataset, type DatasetBundleReceipt, type DatasetSpec } from "./datasets.js";
import type { QaItem } from "./pipeline.js";

const RELEASE = "3205395e897e7318c7b094ef4e6047b9b82dbb03";
const RELEASE_10M = "9b2096193fe74e2837e4713e483351e19817773c";
const CACHE = resolve(repositoryRoot, "eval/data/beam");
const SMOKE_FILE = resolve(repositoryRoot, "eval/data/beam-fixture/100k.json");
export const BEAM_CHUNK_CHARS = 8000;
export const BEAM_INPUT = "conversation-v2";

function shard(tier: string, suffix: string, bytes: number, sha256: string): DatasetSpec {
  const repo = tier === "10M" ? "Mohammadta/BEAM-10M" : "Mohammadta/BEAM";
  const revision = tier === "10M" ? RELEASE_10M : RELEASE;
  const file = tier + "-" + suffix + ".parquet";
  return { name: "BEAM " + tier, file, bytes, sha256, defaultPath: join(CACHE, file),
    url: "https://huggingface.co/datasets/" + repo + "/resolve/" + revision + "/data/" + file,
    revision: repo + "@" + revision };
}

export const BEAM_TIERS = {
  "100K": [shard("100K", "00000-of-00001", 5_429_768, "c0519be25907005ba873c927c50877471d550873039d96c041554d0075a78ace")],
  "500K": [shard("500K", "00000-of-00001", 33_956_263, "af05921c979355038e1761b7cde3d2dd713200dd3071b278de0200f6c7f30122")],
  "1M": [shard("1M", "00000-of-00001", 66_156_374, "41b5acbbb55a586b1305514ef9d9fb03365d9b3331b598a1c2dd7603d93ef533")],
  "10M": [
    shard("10M", "00000-of-00002", 153_844_664, "31d96fd47ec56221d202e68792f26c00e49467dd4b36ee105c36ebd19ef78ad5"),
    shard("10M", "00001-of-00002", 189_980_875, "a4f13fe25af51d57405ae41008689c31d1421377f3efde56a024b441deb2ee65"),
  ],
};
export type BeamTier = keyof typeof BEAM_TIERS;

function list(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || !value.length) throw new Error("Invalid BEAM " + label);
  return value;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid BEAM " + label);
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Invalid BEAM " + label);
  return value;
}

interface HistoryOptions {
  dated?: boolean;
  legacyAnnotations?: boolean;
}

// Both speakers can contain dataset references, sometimes followed by a code sample.
// Strip the annotation before chunking so a split cannot expose half of a reference.
export function beamConversationText(text: string) {
  if (!text.includes("->->")) return text;
  return text.split("\n").map(line => {
    const marker = /(?:^|[ \t])->->[ \t]*(?:\d+[ \t]*(?:,|\r?$)|\r?$)/.exec(line);
    if (!marker) return line;
    const fence = line.indexOf("```", marker.index);
    const message = line.slice(0, marker.index).trimEnd();
    return fence < 0 ? message : message + "\n" + line.slice(fence);
  }).join("\n");
}

export function beamHaystack(chat: unknown, groupKey: string, tier: BeamTier,
  { dated, legacyAnnotations }: HistoryOptions = {}): BeamChunk[] {
  const sessions: BeamChunk[] = [];
  for (const [planIndex, row] of list(chat, "chat").entries()) {
    const batches = tier === "10M" ? list(object(row, "plan")["plan-" + (planIndex + 1)], "plan batches") : [row];
    for (const batch of batches) {
      const messages = tier === "10M" ? list(object(batch, "batch").turns, "turns").flatMap((turn) => list(turn, "turn")) : list(batch, "batch");
      const start = sessions.length;
      let opening: string | undefined;
      let anchor: unknown;
      let conflict = false;
      let chunk = "";
      let turns: Turn[] = [];
      const flush = () => {
        if (!chunk) return;
        sessions.push({ id: groupKey + "/chunk-" + (sessions.length + 1), content: chunk, turns });
        chunk = "";
        turns = [];
      };
      for (const raw of messages) {
        const message = object(raw, "message");
        const role = string(message.role, "role");
        if (typeof message.content !== "string") throw new Error("Invalid BEAM message content");
        const content = legacyAnnotations ? message.content : beamConversationText(message.content);
        if (dated) {
          if (role === "user") opening ??= content;
          const value = message.time_anchor;
          if (value != null && value !== "") {
            anchor ??= value;
            if (value !== anchor) conflict = true;
          }
        }
        const line = role + ": " + content;
        if (chunk.length + line.length + 1 > BEAM_CHUNK_CHARS) flush();
        let remaining = line;
        // Exclude the rendered role label once, even when the message spans several chunks.
        let prefix = role.length + 2;
        while (remaining.length > BEAM_CHUNK_CHARS) {
          const end = /[\uD800-\uDBFF]/.test(remaining[BEAM_CHUNK_CHARS - 1]) ? BEAM_CHUNK_CHARS - 1 : BEAM_CHUNK_CHARS;
          chunk = remaining.slice(0, end);
          turns.push({ role, content: chunk.slice(prefix) });
          prefix = Math.max(0, prefix - end);
          flush();
          remaining = remaining.slice(end);
        }
        chunk += (chunk ? "\n" : "") + remaining;
        turns.push({ role, content: remaining.slice(prefix) });
      }
      flush();
      // A batch can span many chunks. Never infer dates from the batch number or its neighbors.
      const timestamp = dated && !conflict && beamDate(anchor);
      if (timestamp) {
        for (let i = start; i < sessions.length; i++) sessions[i].timestamp = timestamp;
        if (opening) sessions[start].opening = opening;
      }
    }
  }
  return sessions;
}

export async function interpretProbes(rows: Record<string, unknown>[]): Promise<unknown[]> {
  const literals = rows.map((row) => string(row.probing_questions, "probing_questions"));
  return pythonRows(["-c",
    "import ast, json, sys; print(json.dumps([ast.literal_eval(s) for s in json.load(sys.stdin.buffer)]))",
  ], literals, rows.length);
}

export function beamQuestions(groupKey: string, probes: unknown): QaItem[] {
  return Object.entries(object(probes, "probing questions")).flatMap(([type, questions]) =>
    list(questions, type + " questions").map((raw, index) => {
      const q = object(raw, "question");
      const id = groupKey + "/" + type + "-" + (index + 1);
      const rubric = list(q.rubric, id + " rubric").map((nugget) => string(nugget, id + " nugget"));
      const reference = q.answer ?? q.ideal_answer ?? q.ideal_response ?? q.ideal_summary ?? q.expected_compliance;
      const answer = Array.isArray(reference) ? reference.map((entry) => string(entry, id + " reference event")).join("\n")
        : string(reference, id + " reference answer");
      return {
        id, groupKey, type, question: string(q.question, id + " question"), answer, rubric,
        answerability: type === "abstention" ? "unanswerable" : "answerable",
        goldSessionIds: [], haystack: [],
      };
    }));
}

export async function loadBeam(tier: BeamTier, options: HistoryOptions & { data?: string; download: boolean; smoke: boolean }) {
  const items: QaItem[] = [];
  const loaders = new Map<string, () => Promise<BeamChunk[]>>();
  const files: DatasetBundleReceipt["files"] = [];
  const register = async (rows: Record<string, unknown>[], loadChat: (index: number) => Promise<unknown>) => {
    const probes = options.smoke ? rows.map((row) => JSON.parse(string(row.probing_questions, "probing_questions"))) : await interpretProbes(rows);
    for (const [index, row] of rows.entries()) {
      const id = string(row.conversation_id, "conversation_id");
      if (loaders.has(id)) throw new Error("Duplicate BEAM conversation " + id);
      loaders.set(id, async () => beamHaystack(await loadChat(index), id, tier, options));
      items.push(...beamQuestions(id, probes[index]));
    }
  };
  const name = options.smoke ? "BEAM smoke fixture" : "BEAM " + tier;
  const revision = options.smoke ? "agentmemory/beam-fixture@v1" : BEAM_TIERS[tier][0].revision;
  if (options.smoke) {
    const { path, ...receipt } = await ensureDataset({ name, revision, defaultPath: SMOKE_FILE, file: basename(SMOKE_FILE),
      url: "eval/data/beam-fixture/100k.json", sha256: "6d1a18446c5f452abea81276c4b88c4dfed21ed33791077d26572df96a780ce5", bytes: 963 },
    SMOKE_FILE, { download: false, allowUnpinned: false });
    files.push(receipt);
    const rows = list(JSON.parse(readFileSync(path, "utf8")), "fixture").map((row) => object(row, "fixture conversation"));
    await register(rows, async (index) => rows[index].chat);
  } else {
    for (const spec of BEAM_TIERS[tier]) {
      const { path, ...receipt } = await ensureDataset(spec, options.data ? join(options.data, spec.file) : spec.defaultPath,
        { download: options.download, allowUnpinned: false });
      files.push(receipt);
      const file = await asyncBufferFromFile(path);
      const metadata = await parquetMetadataAsync(file);
      const rows = await parquetReadObjects({ file, metadata, columns: ["conversation_id", "probing_questions"] });
      await register(rows, async (index) => (await parquetReadObjects({
        file, metadata, columns: ["chat"], rowStart: index, rowEnd: index + 1,
      }))[0].chat);
    }
  }
  const dataset: DatasetBundleReceipt = { name, revision, files, pinned: files.every((file) => file.pinned) };
  return { items, dataset, loadHaystack: async (groupKey: string) => {
    const loader = loaders.get(groupKey);
    if (!loader) throw new Error("Unknown BEAM conversation " + groupKey);
    return loader();
  } };
}
