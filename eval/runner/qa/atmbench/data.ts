import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { repositoryRoot } from "../../fingerprint.js";
import type { Session } from "../../types.js";
import { ensureDataset, type DatasetBundleReceipt, type DatasetSpec } from "../datasets.js";

export type AtmSplit = "full" | "hard";
type Modality = "email" | "image" | "video";

export const ATM_DATASET = "Jingbiao/ATM-Bench";
const revision = "78e826dc07e97466b2f54443831ef9a83ab8b27c";
const splitFiles = {
  full: ["atm-bench/atm-bench.json", "ab6eaa9df62fb4162e0f5eecd98768a7e3ae721e32d2db2cf227ff41e3295762", 319_224],
  hard: ["atm-bench/atm-bench-hard.json", "acd35f2a172a9741d970d2cf21184ff0af8d79a8bf59967fc8aa33d619f6af4a", 21_342],
} as const;
const corpusFiles = [
  ["raw_memory/email/emails.json", "5c82c38e7f18923a9eba3af321663a8a5bd70e94e0d5e59e987141c71219a8af", 5_037_231],
  ["processed_memory/image_batch_results.json", "7204e8b4ab1a0fea97f2003058213742d47589e09636941f8d83b2e77c33e0a1", 27_531_919],
  ["processed_memory/video_batch_results.json", "88ed14ce32afde1a4d54d5b77a0e7f84305b543186307be6c9bc34119342727a", 1_742_096],
] as const;

function spec([file, sha256, bytes]: readonly [string, string, number]): DatasetSpec {
  return {
    name: "ATM-Bench", file: "data/" + file, sha256, bytes,
    revision: ATM_DATASET + "@" + revision,
    url: `https://huggingface.co/datasets/${ATM_DATASET}/resolve/${revision}/data/${file}`,
    defaultPath: resolve(repositoryRoot, "eval/data/atmbench", posix.basename(file)),
  };
}

export interface AtmQuestion {
  id: string;
  question: string;
  type: string;
  evidenceIds: string[];
  modality: Modality | "media" | "mixed";
}

type Row = Record<string, unknown>;

function rows(value: unknown, label: string): Row[] {
  if (!Array.isArray(value) || !value.length || value.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error("Invalid ATM-Bench " + label);
  }
  return value as Row[];
}

function field(row: Row, key: string, required = false): string {
  const value = row[key];
  if (typeof value !== "string" || (required && !value.trim())) throw new Error("Invalid ATM-Bench field: " + key);
  return value;
}

export function loadAtmBench(questions: unknown, emails: unknown, images: unknown, videos: unknown): {
  sessions: Session[];
  questions: AtmQuestion[];
} {
  const modalities = new Map<string, Modality>();
  const sessions: Session[] = [];
  for (const [modality, input] of [["email", emails], ["image", images], ["video", videos]] as const) {
    for (const row of rows(input, modality)) {
      const id = modality === "email"
        ? field(row, "id", true)
        : posix.parse(field(row, modality + "_path", true)).name;
      if (!id || modalities.has(id)) throw new Error("Invalid or duplicate ATM-Bench memory ID: " + id);
      const common = ["ID: " + id];
      if (modality !== "email") common.push("Type: " + modality);
      common.push("Timestamp: " + field(row, "timestamp"));
      if (modality === "email") {
        common.push("Summary: " + field(row, "short_summary"), "Detail: " + field(row, "detail"));
      } else {
        const tags = row.tags;
        if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string")) throw new Error("Invalid ATM-Bench tags: " + id);
        common.push("Location: " + field(row, "location_name"), "Short Caption: " + field(row, "short_caption"),
          "Caption: " + field(row, "caption"), "OCR: " + field(row, "ocr_text"), "Tags: " + tags.join(", "));
      }
      modalities.set(id, modality);
      sessions.push({ id, content: common.join("\n") });
    }
  }

  const questionIds = new Set<string>();
  return { sessions, questions: rows(questions, "questions").map((row) => {
    const id = field(row, "id", true);
    if (questionIds.has(id)) throw new Error("Duplicate ATM-Bench question ID: " + id);
    questionIds.add(id);
    const gold = row.evidence_ids;
    if (!Array.isArray(gold) || !gold.length || gold.some((item) => typeof item !== "string" || !modalities.has(item))) {
      throw new Error("Invalid or missing ATM-Bench evidence for question " + id);
    }
    const evidenceIds = [...new Set<string>(gold)];
    const sources = new Set(evidenceIds.map((item) => modalities.get(item)!));
    const modality = sources.size === 1 ? modalities.get(evidenceIds[0])! : sources.has("email") ? "mixed" : "media";
    return { id, question: field(row, "question", true), type: field(row, "qtype", true), evidenceIds, modality };
  }) };
}

export async function prepareAtmBench(split: AtmSplit, offline: boolean) {
  const files = await Promise.all([splitFiles[split], ...corpusFiles].map((pin) => {
    const file = spec(pin);
    return ensureDataset(file, file.defaultPath, { download: !offline, allowUnpinned: false });
  }));
  const [questions, emails, images, videos] = files.map(({ path }) => JSON.parse(readFileSync(path, "utf8")) as unknown);
  const dataset: DatasetBundleReceipt = {
    name: "ATM-Bench", revision: files[0].revision, files: files.map(({ path, ...file }) => file),
    pinned: files.every((file) => file.pinned),
  };
  const answers = new Map(rows(questions, "questions").map(row => [field(row, "id", true), field(row, "answer", true)]));
  return { ...loadAtmBench(questions, emails, images, videos), dataset, answers };
}

export function atmFixture() {
  const media = { timestamp: "", location_name: "", short_caption: "", ocr_text: "", tags: [] };
  return loadAtmBench(
    [
      { id: "q1", question: "orchid", qtype: "open_end", evidence_ids: ["photo"] },
      { id: "q2", question: "kayaking", qtype: "list_recall", evidence_ids: ["email1", "video"] },
      { id: "q3", question: "sesquipedalian", qtype: "number", evidence_ids: ["email1"] },
    ],
    [{ id: "email1", timestamp: "", short_summary: "kayaking", detail: "river" }],
    [{ ...media, image_path: "image/photo.jpg", caption: "orchid" }],
    [{ ...media, video_path: "video/video.mp4", caption: "parrot" }],
  );
}
