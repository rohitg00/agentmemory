import * as zlib from "node:zlib";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { stripImportData } from "../functions/privacy.js";

const maxBytes = 32 * 1024 * 1024;

export type Row = Record<string, unknown>;

export function object(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function restrictedMetadata(row: Row, restricted: (meta: Row) => boolean): boolean {
  for (const field of [row, row.metadata, row.meta]) {
    const meta = typeof field === "string" && field.trimStart().startsWith("{") ? parseJson(field) : field;
    if (!object(meta)) continue;
    if (meta !== row && restricted(meta)) return true;
    const privacy = meta.privacy;
    if (typeof privacy === "string" && /^(private|hidden|sensitive|restricted)$/i.test(privacy.trim())) return true;
    if (object(privacy) && restricted(privacy)) return true;
  }
  return false;
}

export function scrubImportText(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").normalize("NFC");
  return stripImportData(normalized);
}

export function filterImportText(text: string): string {
  const result = scrubImportText(text).trim();
  return result.replace(/\[REDACTED(?:_SECRET)?\]/g, "").trim() ? result : "";
}

// Node 22 may stop after one frame and accept a truncated tail. Walk the
// frame boundaries (RFC 8878 section 3.1) and let zlib validate each frame.
function decompressFrames(input: Buffer): Buffer {
  const MAX_ZSTD_FRAMES = 10_000;
  let frames = 0;
  let offset = 0;
  let total = 0;
  const chunks: Buffer[] = [];
  function take(length: number) {
    const start = offset;
    offset += length;
    if (offset > input.length) throw new Error("Truncated Zstandard frame");
    return start;
  }
  while (offset < input.length) {
    if (++frames > MAX_ZSTD_FRAMES) throw new Error("Too many Zstandard frames");
    const start = take(4);
    const magic = input.readUInt32LE(start);
    if ((magic >>> 4) === 0x184d2a5) {
      take(input.readUInt32LE(take(4)));
      continue;
    }
    if (magic !== 0xfd2fb528) throw new Error("Invalid Zstandard frame");
    const header = input[take(1)]!;
    const single = (header & 32) !== 0;
    if (!single) take(1);
    take([0, 1, 2, 4][header & 3]!);
    take([single ? 1 : 0, 2, 4, 8][header >>> 6]!);
    let block: number;
    do {
      block = input.readUIntLE(take(3), 3);
      const type = (block >>> 1) & 3;
      if (type === 3) throw new Error("Invalid Zstandard block");
      take(type === 1 ? 1 : block >>> 3);
    } while (!(block & 1));
    if (header & 4) take(4);
    const decoded = zlib.zstdDecompressSync(input.subarray(start, offset), {
      maxOutputLength: Math.max(1, maxBytes - total),
    });
    total += decoded.length;
    if (total > maxBytes) throw new Error("Decoded import exceeds 32 MiB");
    if (decoded.length) chunks.push(Buffer.from(decoded));
  }
  return Buffer.concat(chunks, total);
}

export async function readImportFile(path: string, zstd = false): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
  if (!file) throw new Error("Cannot open the import file. Check the path and permissions.");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Expected a regular file.");
    const { size } = stat;
    if (size > maxBytes) throw new Error("Import files can be at most 32 MiB. Split the export first.");
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error("The file changed during the read. Retry with a stable export.");
    if (zstd && !zlib.zstdDecompressSync) throw new Error("Use a Node runtime with Zstandard support");
    const content = zstd ? decompressFrames(bytes.subarray(0, size)) : bytes.subarray(0, size);
    if (!content.length || content.includes(0)) throw new Error("Expected a nonempty UTF-8 text file.");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(content);
    } catch {
      throw new Error("Expected a UTF-8 file. Extract archives before importing.");
    }
  } finally {
    await file.close();
  }
}

export function parseJson(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    throw new Error("Invalid JSON. Check the export format.");
  }
}

export function parseJsonLines(input: string): unknown[] {
  const rows: unknown[] = [];
  let line = 0;
  for (const match of input.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    line++;
    if (!match[0].trim()) continue;
    if (rows.length >= 100_000) throw new Error("Split JSONL files larger than 100,000 records before importing.");
    try {
      rows.push(JSON.parse(match[0]));
    } catch {
      throw new Error("Invalid JSON on line " + line + ".");
    }
  }
  return rows;
}
