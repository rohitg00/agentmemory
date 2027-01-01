import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import type { IIIClient } from "iii-sdk";
import { collectAll, readPages, type StateKV } from "../state/kv.js";
import { KV, fingerprintId } from "../state/schema.js";
import type {
  Memory,
  Lesson,
  Crystal,
  Session,
} from "../types.js";
import { recordAudit } from "./audit.js";
import { confinePath, mkdirConfined, writeConfinedFile } from "./path-guard.js";

const DEFAULT_EXPORT_ROOT = join(homedir(), ".agentmemory");
const MAX_NOTE_STEM_LENGTH = 100;

function getExportRoot(): string {
  return resolve(process.env["AGENTMEMORY_EXPORT_ROOT"] || DEFAULT_EXPORT_ROOT);
}

async function resolveVaultDir(vaultDir?: string): Promise<string | null> {
  const root = getExportRoot();
  const confined = await confinePath(vaultDir || join(root, "vault"), [root]);
  return confined.ok ? confined.path : null;
}

function truncateSafe(str: string, maxLen: number): string {
  const truncated = str.slice(0, maxLen);
  const last = truncated.charCodeAt(truncated.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? truncated.slice(0, -1) : truncated;
}

function sanitize(name: string): string {
  return truncateSafe(name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_"), MAX_NOTE_STEM_LENGTH);
}

function noteStemKey(stem: string): string {
  return stem.toLowerCase().normalize("NFC");
}

function allocateNoteStems(records: readonly { id: string }[]): Map<string, string> {
  const ids = [...new Set(records.map(({ id }) => id))].sort();
  const bases = ids.map(sanitize);
  const used = new Set(bases.map(noteStemKey));
  const nextSuffix = new Map<string, number>();
  const stems = new Map<string, string>();

  for (const [index, id] of ids.entries()) {
    const base = bases[index];
    const key = noteStemKey(base);
    if (id === base && !nextSuffix.has(key)) {
      stems.set(id, base);
      nextSuffix.set(key, 2);
    }
  }

  for (const [index, id] of ids.entries()) {
    if (stems.has(id)) continue;
    const base = bases[index];
    const key = noteStemKey(base);
    let suffix = nextSuffix.get(key);
    let stem = base;
    if (suffix !== undefined) {
      do {
        const ending = `-${suffix++}`;
        stem = truncateSafe(base, MAX_NOTE_STEM_LENGTH - ending.length) + ending;
      } while (used.has(noteStemKey(stem)));
      used.add(noteStemKey(stem));
    }
    stems.set(id, stem);
    nextSuffix.set(key, suffix ?? 2);
  }

  return stems;
}

function noteTarget(id: string, folder: string, stems: ReadonlyMap<string, string>): string {
  const stem = stems.get(id);
  return stem === undefined ? id : `${folder}/${stem}`;
}

function hasExportId<T extends { id?: unknown }>(
  item: T | null | undefined,
): item is T & { id: string } {
  return !!item && typeof (item as { id?: unknown }).id === "string" && (item as { id: string }).id.length > 0;
}

function safeArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function safeString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function safeTimestamp(value: unknown): number {
  if (typeof value !== "string") return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

function toFrontmatter(obj: Record<string, unknown>): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}: [${value.map((v) => JSON.stringify(String(v))).join(", ")}]`);
    } else {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

function memoryToMd(m: Memory, stems: ReadonlyMap<string, string>): string {
  const concepts = safeArray<string>(m.concepts);
  const files = safeArray<string>(m.files);
  const relatedIds = safeArray<string>(m.relatedIds);
  const supersedes = safeArray<string>(m.supersedes);
  const title = safeString(m.title, m.id);

  const fm = toFrontmatter({
    id: m.id,
    type: m.type,
    created: m.createdAt,
    updated: m.updatedAt,
    strength: m.strength,
    version: m.version,
    concepts,
    files,
  });

  const relatedLines = relatedIds.map((id) => `- [[${noteTarget(id, "memories", stems)}]]`).join("\n");
  const supersedesLines = supersedes
    .map((id) => `- [[${noteTarget(id, "memories", stems)}]] (superseded)`)
    .join("\n");

  const sections = [
    fm,
    "",
    `# ${title}`,
    "",
    safeString(m.content),
  ];

  if (concepts.length > 0) {
    sections.push(
      "",
      "## Concepts",
      concepts.map((c) => `#${c.replace(/\s+/g, "-")}`).join(" "),
    );
  }
  if (relatedLines) {
    sections.push("", "## Related", relatedLines);
  }
  if (supersedesLines) {
    sections.push("", "## Supersedes", supersedesLines);
  }

  return sections.join("\n");
}

function lessonToMd(l: Lesson, sourceTarget: (id: string) => string): string {
  const tags = safeArray<string>(l.tags);
  const sourceIds = safeArray<string>(l.sourceIds);
  const content = safeString(l.content);
  const headline = content ? content.slice(0, 80) : l.id;

  const fm = toFrontmatter({
    id: l.id,
    type: "lesson",
    source: l.source,
    confidence: l.confidence,
    reinforcements: l.reinforcements,
    created: l.createdAt,
    updated: l.updatedAt,
    project: l.project,
    tags,
    decayRate: l.decayRate,
  });

  const sourceLinks = sourceIds.map((id) => `- [[${sourceTarget(id)}]]`).join("\n");

  const sections = [
    fm,
    "",
    `# Lesson: ${headline}`,
    "",
    content,
  ];

  if (l.context) {
    sections.push("", "## Context", l.context);
  }
  if (tags.length > 0) {
    sections.push(
      "",
      "## Tags",
      tags.map((t) => `#${t.replace(/\s+/g, "-")}`).join(" "),
    );
  }
  if (sourceLinks) {
    sections.push("", "## Sources", sourceLinks);
  }

  return sections.join("\n");
}

function crystalToMd(c: Crystal): string {
  const keyOutcomes = safeArray<string>(c.keyOutcomes);
  const lessons = safeArray<string>(c.lessons);
  const filesAffected = safeArray<string>(c.filesAffected);
  const sourceActionIds = safeArray<string>(c.sourceActionIds);
  const narrative = safeString(c.narrative);
  const headline = narrative ? narrative.slice(0, 80) : c.id;

  const fm = toFrontmatter({
    id: c.id,
    type: "crystal",
    created: c.createdAt,
    project: c.project,
    sessionId: c.sessionId,
    filesAffected,
  });

  const actionLinks = sourceActionIds.map((id) => `- [[${id}]]`).join("\n");

  const sections = [
    fm,
    "",
    `# Crystal: ${headline}`,
    "",
    narrative,
    "",
    "## Key Outcomes",
    ...keyOutcomes.map((o) => `- ${o}`),
  ];

  if (lessons.length > 0) {
    sections.push("", "## Lessons", ...lessons.map((l) => `- ${l}`));
  }
  if (filesAffected.length > 0) {
    sections.push("", "## Files", ...filesAffected.map((f) => `- \`${f}\``));
  }
  if (actionLinks) {
    sections.push("", "## Source Actions", actionLinks);
  }

  return sections.join("\n");
}

function sessionToMd(s: Session): string {
  const project = safeString(s.project, "unknown");
  const status = safeString(s.status, "unknown");
  const startedAt = safeString(s.startedAt, "");
  const cwd = safeString(s.cwd, "");

  const fm = toFrontmatter({
    id: s.id,
    type: "session",
    project,
    status,
    started: startedAt || undefined,
    ended: s.endedAt,
    observations: s.observationCount,
  });

  return [
    fm,
    "",
    `# Session: ${project}`,
    "",
    `**Status:** ${status}`,
    startedAt ? `**Started:** ${startedAt}` : "",
    s.endedAt ? `**Ended:** ${s.endedAt}` : "",
    `**Observations:** ${s.observationCount ?? 0}`,
    cwd ? `**CWD:** \`${cwd}\`` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

interface ExportError {
  id: string;
  path: string;
  error: string;
}

async function exportPrinciples(kv: StateKV, vaultDir: string, project: string, roots: string[]) {
  const folder = `principles/${fingerprintId("project", JSON.stringify(project))}`;
  const dir = join(vaultDir, folder);
  for (const path of [vaultDir, join(vaultDir, "principles"), dir]) {
    await mkdirConfined(path, roots);
    if (!(await lstat(path)).isDirectory()) throw new Error("Refusing a linked principles directory");
  }

  async function create(path: string, content: string) {
    // Avoid temporary writes on repeat exports. The exclusive create still guards races.
    if (await lstat(path).then(stat => stat.isFile(), () => false)) return false;
    try {
      await writeConfinedFile(path, content, roots, { overwrite: false });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST" && (await lstat(path)).isFile()) return false;
      throw err;
    }
  }

  const links: string[] = [];
  let created = 0;
  for await (const page of readPages<Lesson>(kv, KV.lessons, { pageSize: 100 })) {
    for (const lesson of page) {
      if (!hasExportId(lesson) || lesson.deleted || lesson.project !== project) continue;
      const text = safeString(lesson.content).trim();
      if (!text) continue;
      const stem = fingerprintId("lesson", JSON.stringify(lesson.id));
      const title = truncateSafe(text.replace(/[\s[\]|<>\\]+/g, " "), 80).trim() || stem;
      const note = [
        toFrontmatter({ id: lesson.id, project, type: "principle", status: "unverified" }),
        "", "# Principle", "", text.replace(/[\\`![\]<>*_#|~$]/g, "\\$&"),
        "", "## Verification", "",
        "- Check file or command", "- Counterexample", "- Date (YYYY-MM-DD)", "- Outcome", "",
      ].join("\n");
      if (await create(join(dir, `${stem}.md`), note)) created++;
      links.push(`- [[${folder}/${stem}|${title}]]`);
    }
  }

  // A changed link set gets its own index, so even edits to earlier indexes survive.
  const index = [toFrontmatter({ project }), "", "# Project principles", "", ...links.sort(), ""].join("\n");
  const indexPath = join(dir, `${fingerprintId("index", index)}.md`);
  await create(indexPath, index);
  const exported = { principles: created };
  const preserved = links.length - created;
  await recordAudit(kv, "obsidian_export", "mem::obsidian-export", [], { vaultDir, project, stats: exported, preserved });
  return { success: true, vaultDir, project, indexPath, exported, preserved };
}

export function registerObsidianExportFunction(
  sdk: IIIClient,
  kv: StateKV,
): void {
  sdk.registerFunction("mem::obsidian-export",
    async (data: { vaultDir?: string; types?: string[]; principles?: boolean; project?: string } | undefined) => {
      if (!data || typeof data !== "object") {
        return { success: false, error: "payload is required" };
      }
      if (data.vaultDir !== undefined && typeof data.vaultDir !== "string") {
        return { success: false, error: "vaultDir must be a string" };
      }
      if (data.principles !== undefined && typeof data.principles !== "boolean") {
        return { success: false, error: "principles must be a boolean" };
      }
      if (!data.principles && data.project !== undefined) {
        return { success: false, error: "project requires principles: true" };
      }
      if (data.types !== undefined) {
        if (
          !Array.isArray(data.types) ||
          !data.types.every((t): t is string => typeof t === "string")
        ) {
          return { success: false, error: "types must be an array of strings" };
        }
      }

      const vaultDir = await resolveVaultDir(data.vaultDir);
      if (!vaultDir) {
        return {
          success: false,
          error: `vaultDir must be inside ${getExportRoot()}`,
        };
      }
      const exportTypes = new Set(
        data.types ?? ["memories", "lessons", "crystals", "sessions"],
      );

      const dirs = {
        memories: join(vaultDir, "memories"),
        lessons: join(vaultDir, "lessons"),
        crystals: join(vaultDir, "crystals"),
        sessions: join(vaultDir, "sessions"),
      };

      try {
        const roots = [getExportRoot()];
        if (data.principles) {
          if (typeof data.project !== "string" || !data.project.trim() || data.project !== data.project.trim() ||
              data.project === "*" || data.types !== undefined) {
            return { success: false, error: "Principles require a project and cannot be combined with types" };
          }
          return await exportPrinciples(kv, vaultDir, data.project, roots);
        }
        await Promise.all(Object.values(dirs).map((dir) => mkdirConfined(dir, roots)));

        const stats = { memories: 0, lessons: 0, crystals: 0, sessions: 0 };
        const errors: ExportError[] = [];
        const memoryMoc: string[] = [];
        const lessonMoc: string[] = [];
        const crystalMoc: string[] = [];
        const sessionMoc: string[] = [];

        const exportLessons = exportTypes.has("lessons");
        const exportMemories = exportTypes.has("memories");
        const exportCrystals = exportTypes.has("crystals");
        const exportSessions = exportTypes.has("sessions");
        const [memories, lessons, crystals, sessions] = await Promise.all([
          exportMemories || exportLessons ? collectAll<Memory>(kv, KV.memories) : Promise.resolve([] as Memory[]),
          exportLessons ? kv.list<Lesson>(KV.lessons) : Promise.resolve([] as Lesson[]),
          exportCrystals || exportLessons ? kv.list<Crystal>(KV.crystals) : Promise.resolve([] as Crystal[]),
          exportSessions || exportLessons ? kv.list<Session>(KV.sessions) : Promise.resolve([] as Session[]),
        ]);

        const latestMemories = memories.filter(
          (m): m is Memory & { id: string } => hasExportId(m) && m.isLatest === true,
        );
        const activeLessons = lessons.filter(
          (l): l is Lesson & { id: string } => hasExportId(l) && !l.deleted,
        );
        const validCrystals = crystals.filter(hasExportId);
        const recentSessions = sessions
          .filter(hasExportId)
          .sort((a, b) => safeTimestamp(b.startedAt) - safeTimestamp(a.startedAt))
          .slice(0, 50);

        const memoryStems = allocateNoteStems(latestMemories);
        const lessonStems = allocateNoteStems(activeLessons);
        const crystalStems = allocateNoteStems(validCrystals);
        const sessionStems = allocateNoteStems(recentSessions);

        for (const m of exportMemories ? latestMemories : []) {
          const stem = memoryStems.get(m.id)!;
          const filepath = join(dirs.memories, `${stem}.md`);
          try {
            await writeConfinedFile(filepath, memoryToMd(m, memoryStems), roots);
            stats.memories++;
            memoryMoc.push(
              `- [[memories/${stem}|${safeString(m.title, m.id)}]] (${m.type}, strength: ${m.strength ?? 0})`,
            );
          } catch (err) {
            errors.push({
              id: m.id,
              path: filepath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        for (const l of activeLessons) {
          const stem = lessonStems.get(l.id)!;
          const filepath = join(dirs.lessons, `${stem}.md`);
          try {
            const sourceTarget = (id: string) => {
              if (l.source === "crystal") return noteTarget(id, "crystals", crystalStems);
              if (l.source === "consolidation") return noteTarget(id, "sessions", sessionStems);
              if (sessionStems.has(id)) return noteTarget(id, "sessions", sessionStems);
              if (crystalStems.has(id)) return noteTarget(id, "crystals", crystalStems);
              return noteTarget(id, "memories", memoryStems);
            };
            await writeConfinedFile(filepath, lessonToMd(l, sourceTarget), roots);
            stats.lessons++;
            const headline = safeString(l.content).slice(0, 60) || l.id;
            lessonMoc.push(
              `- [[lessons/${stem}|${headline}]] (confidence: ${l.confidence ?? 0})`,
            );
          } catch (err) {
            errors.push({
              id: l.id,
              path: filepath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        for (const c of exportCrystals ? validCrystals : []) {
          const stem = crystalStems.get(c.id)!;
          const filepath = join(dirs.crystals, `${stem}.md`);
          try {
            await writeConfinedFile(filepath, crystalToMd(c), roots);
            stats.crystals++;
            const headline = safeString(c.narrative).slice(0, 60) || c.id;
            crystalMoc.push(`- [[crystals/${stem}|${headline}]]`);
          } catch (err) {
            errors.push({
              id: c.id,
              path: filepath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        for (const s of exportSessions ? recentSessions : []) {
          const stem = sessionStems.get(s.id)!;
          const filepath = join(dirs.sessions, `${stem}.md`);
          try {
            await writeConfinedFile(filepath, sessionToMd(s), roots);
            stats.sessions++;
            sessionMoc.push(
              `- [[sessions/${stem}|${safeString(s.project, "unknown")} (${safeString(s.status, "unknown")})]]`,
            );
          } catch (err) {
            errors.push({
              id: s.id,
              path: filepath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const exportedAt = new Date().toISOString();
        const moc = [
          "---",
          "type: moc",
          `exported: ${exportedAt}`,
          "---",
          "",
          "# agentmemory vault",
          "",
          `Exported: ${exportedAt}`,
          "",
          `## Memories (${stats.memories})`,
          ...memoryMoc,
          "",
          `## Lessons (${stats.lessons})`,
          ...lessonMoc,
          "",
          `## Crystals (${stats.crystals})`,
          ...crystalMoc,
          "",
          `## Sessions (${stats.sessions})`,
          ...sessionMoc,
        ].join("\n");

        await writeConfinedFile(join(vaultDir, "MOC.md"), moc, roots);

        await recordAudit(kv, "obsidian_export", "mem::obsidian-export", [], {
          vaultDir,
          stats,
        });

        return {
          success: true,
          exported: stats,
          errors: errors.length > 0 ? errors : undefined,
          vaultDir,
        };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
          vaultDir,
        };
      }
    },
  );
}
