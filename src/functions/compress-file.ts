import { isUtf8 } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { IIIClient } from "iii-sdk";
import type { MemoryProvider } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { isNoopProvider } from "../providers/noop.js";
import { recordAudit } from "./audit.js";
import { allowedFileRoots, confinePath, expandHome, writeConfinedFile } from "./path-guard.js";

const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const SENSITIVE_PATH_TERMS = [
  "secret",
  "credential",
  "private_key",
  ".env",
  "id_rsa",
  "token",
];

const COMPRESS_FILE_SYSTEM_PROMPT = `You compress markdown while preserving structure.
Rules:
- Keep all headings exactly as-is.
- Keep all URLs exactly as-is.
- Keep all fenced code blocks exactly as-is.
- Do not remove sections; shorten prose under each section.
- Output only markdown, no wrappers or explanations.`;

function stripMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:markdown|md)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

function extractUrls(text: string): string[] {
  return Array.from(new Set(text.match(/https?:\/\/[^\s)]+/g) || []));
}

function extractHeadings(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^#{1,6}\s+/.test(line));
}

function extractCodeBlocks(text: string): string[] {
  return text.match(/```[\s\S]*?```/g) || [];
}

function validateCompression(original: string, compressed: string): string[] {
  if (!compressed) return ["compressed output is empty"];

  const errors: string[] = [];

  const originalHeadings = extractHeadings(original);
  const compressedHeadings = extractHeadings(compressed);
  for (const heading of originalHeadings) {
    if (!compressedHeadings.includes(heading)) {
      errors.push(`missing heading: ${heading}`);
    }
  }

  const originalUrls = extractUrls(original).sort();
  const compressedUrls = extractUrls(compressed).sort();
  if (originalUrls.length !== compressedUrls.length) {
    errors.push("url count changed");
  } else {
    for (let i = 0; i < originalUrls.length; i++) {
      if (originalUrls[i] !== compressedUrls[i]) {
        errors.push("url set changed");
        break;
      }
    }
  }

  const originalBlocks = extractCodeBlocks(original);
  const compressedBlocks = extractCodeBlocks(compressed);
  if (originalBlocks.length !== compressedBlocks.length) {
    errors.push("code block count changed");
  } else {
    for (let i = 0; i < originalBlocks.length; i++) {
      if (originalBlocks[i] !== compressedBlocks[i]) {
        errors.push("code block content changed");
        break;
      }
    }
  }

  return errors;
}

function writeFailure(err: unknown, fallback: string): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ELOOP" || code === "EINVAL") return "symlinks are not supported";
  if (code) return fallback;
  return err instanceof Error ? err.message : fallback;
}

function resolveBackupPath(filePath: string): string {
  const base = basename(filePath, extname(filePath));
  const name = base.endsWith(".original")
    ? `${base}.backup`
    : `${base}.original`;
  return join(dirname(filePath), `${name}.md`);
}

export function registerCompressFileFunction(
  sdk: IIIClient,
  kv: StateKV,
  provider: MemoryProvider,
): void {
  sdk.registerFunction(
    "mem::compress-file",
    async (data: { filePath: string }) => {
      if (!data?.filePath || typeof data.filePath !== "string") {
        return { success: false, error: "filePath is required" };
      }
      if (isNoopProvider(provider)) {
        return {
          success: false,
          error: "no_provider",
          reason: "Configure an LLM provider to compress files.",
        };
      }

      const requestedPath = resolve(expandHome(data.filePath));
      const lowerPath = requestedPath.toLowerCase();
      if (extname(requestedPath).toLowerCase() !== ".md") {
        return { success: false, error: "filePath must point to a .md file" };
      }
      if (SENSITIVE_PATH_TERMS.some((term) => lowerPath.includes(term))) {
        return { success: false, error: "refusing to process sensitive-looking path" };
      }

      let source: BigIntStats;
      try {
        source = await lstat(requestedPath, { bigint: true });
        if (source.isSymbolicLink()) {
          return { success: false, error: "symlinks are not supported" };
        }
        if (!source.isFile()) return { success: false, error: "expected a regular file" };
      } catch {
        return { success: false, error: "file not found" };
      }

      const confined = await confinePath(requestedPath);
      if (!confined.ok) {
        return { success: false, error: confined.error };
      }
      const absolutePath = confined.path;

      let bytes: Buffer;
      try {
        bytes = await readFile(absolutePath, { flag: READ_FLAGS });
      } catch {
        return { success: false, error: "failed to read file" };
      }

      if (!isUtf8(bytes)) return { success: false, error: "expected a UTF-8 markdown file" };
      const original = bytes.toString("utf8");
      if (!original.trim()) {
        return { success: true, skipped: true, reason: "file is empty" };
      }

      const roots = allowedFileRoots();
      const backup = await confinePath(resolveBackupPath(absolutePath), roots);
      if (!backup.ok) {
        return { success: false, error: backup.error };
      }
      try {
        await lstat(backup.path);
        return { success: false, error: "backup file already exists" };
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          return { success: false, error: writeFailure(err, "failed to check backup file") };
        }
      }

      const response = await provider.summarize(
        COMPRESS_FILE_SYSTEM_PROMPT,
        `Compress this markdown file while preserving structure and code blocks:\n\n${original}`,
      );
      const compressed = stripMarkdownFence(response);
      const validationErrors = validateCompression(original, compressed);
      if (validationErrors.length > 0) {
        return {
          success: false,
          error: "compression validation failed",
          details: validationErrors,
        };
      }

      const checkSource = async () => {
        const current = await confinePath(absolutePath, roots);
        if (current.ok) {
          const stat = await lstat(current.path, { bigint: true }).catch(() => null);
          if (stat?.isFile() && stat.dev === source.dev && stat.ino === source.ino && stat.mode === source.mode) {
            const contents = await readFile(current.path, { flag: READ_FLAGS }).catch(() => null);
            if (contents?.equals(bytes)) return;
          }
        }
        throw new Error("file changed during compression");
      };

      let backupPath: string;
      try {
        await checkSource();
        backupPath = await writeConfinedFile(backup.path, original, roots, { overwrite: false });
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          return { success: false, error: "backup file already exists" };
        }
        return { success: false, error: writeFailure(err, "failed to write backup file") };
      }

      try {
        await writeConfinedFile(absolutePath, compressed, roots, { beforeReplace: checkSource });
      } catch (err: unknown) {
        return { success: false, error: writeFailure(err, "failed to write compressed file"), backupPath };
      }

      try {
        await recordAudit(kv, "compress", "mem::compress-file", [], {
          filePath: absolutePath,
          backupPath,
          originalChars: original.length,
          compressedChars: compressed.length,
        });
      } catch {}

      return {
        success: true,
        filePath: absolutePath,
        backupPath,
        originalChars: original.length,
        compressedChars: compressed.length,
      };
    },
  );
}
