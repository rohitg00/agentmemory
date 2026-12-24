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
    const content = zstd ? zlib.zstdDecompressSync(bytes.subarray(0, size), { maxOutputLength: maxBytes }) : bytes.subarray(0, size);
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
