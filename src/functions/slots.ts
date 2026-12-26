import type { ISdk } from "iii-sdk";
import type { MemorySlot, CompressedObservation } from "../types.js";
import { KV, slotKey } from "../state/schema.js";
import { StateKV } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { recordAudit } from "./audit.js";
import { getEnvVar } from "../config.js";
import { logger } from "../logger.js";

type SlotScope = "project" | "global";
type StoredSlot = MemorySlot & { deleted?: boolean };

const DEFAULT_SIZE_LIMIT = 2000;

export const DEFAULT_SLOTS: ReadonlyArray<
  Omit<MemorySlot, "createdAt" | "updatedAt">
> = [
  {
    label: "persona",
    content: "",
    sizeLimit: 1000,
    description:
      "How the agent should see itself: role, tone, behavioural guidelines.",
    pinned: true,
    readOnly: false,
    scope: "global",
  },
  {
    label: "user_preferences",
    content: "",
    sizeLimit: 2000,
    description:
      "Coding style, tool preferences, naming conventions, and other habits the user wants preserved across sessions.",
    pinned: true,
    readOnly: false,
    scope: "global",
  },
  {
    label: "tool_guidelines",
    content: "",
    sizeLimit: 1500,
    description:
      "Rules the agent should follow when picking or sequencing tools (e.g. prefer X over Y, never run Z without confirmation).",
    pinned: true,
    readOnly: false,
    scope: "global",
  },
  {
    label: "project_context",
    content: "",
    sizeLimit: 3000,
    description:
      "Architecture decisions, codebase conventions, build/test commands, and cross-cutting constraints for the current project.",
    pinned: true,
    readOnly: false,
    scope: "project",
  },
  {
    label: "guidance",
    content: "",
    sizeLimit: 1500,
    description:
      "Active advice for the next session: what to focus on, what to avoid, open risks.",
    pinned: true,
    readOnly: false,
    scope: "project",
  },
  {
    label: "pending_items",
    content: "",
    sizeLimit: 2000,
    description:
      "Unfinished work, explicit TODOs, and promises made but not yet delivered.",
    pinned: true,
    readOnly: false,
    scope: "project",
  },
  {
    label: "session_patterns",
    content: "",
    sizeLimit: 1500,
    description:
      "Recurring behaviours and common struggles observed across recent sessions.",
    pinned: false,
    readOnly: false,
    scope: "project",
  },
  {
    label: "self_notes",
    content: "",
    sizeLimit: 1500,
    description:
      "Free-form notes the agent keeps for itself: hypotheses, dead ends, things to revisit.",
    pinned: false,
    readOnly: false,
    scope: "project",
  },
];

// Read merged env so values loaded from ~/.agentmemory/.env are
// honoured. process.env alone misses .env-only exports (#678).
export function isSlotsEnabled(): boolean {
  return getEnvVar("AGENTMEMORY_SLOTS") === "true";
}

export function isReflectEnabled(): boolean {
  return getEnvVar("AGENTMEMORY_REFLECT") === "true";
}

function scopeKv(scope: SlotScope): string {
  return scope === "global" ? KV.globalSlots : KV.slots;
}

function projectName(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function withSlotLock<T>(label: string, project: string | undefined, run: () => Promise<T>): Promise<T> {
  // Every project can fall back to the same global record. Lock it before the project key.
  return withKeyedLock("slot:" + label, () =>
    project ? withKeyedLock("slot:" + slotKey(label, project), run) : run(),
  );
}

function nowIso(): string {
  return new Date().toISOString();
}

export function truncateAtLineBoundaryFromEnd(text: string, sizeLimit: number): string {
  if (sizeLimit <= 0) return "";
  if (text.length <= sizeLimit) return text;
  const start = text.length - sizeLimit;
  if (text[start - 1] === "\n") return text.slice(start);
  const newline = text.indexOf("\n", start);
  if (newline >= 0 && newline < text.length - 1) return text.slice(newline + 1);
  return text.slice(start).replace(/^[\uDC00-\uDFFF]/, "");
}

export function truncateAtLineBoundaryFromStart(text: string, sizeLimit: number): string {
  if (sizeLimit <= 0) return "";
  if (text.length <= sizeLimit) return text;
  const end = text.startsWith("\r\n", sizeLimit) ? sizeLimit : text.lastIndexOf("\n", sizeLimit);
  return text.slice(0, end > 0 ? end : sizeLimit).replace(/[\r\uD800-\uDBFF]$/, "");
}

function validateLabel(label: unknown): string | null {
  if (typeof label !== "string") return null;
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (!/^[a-z][a-z0-9_]*$/.test(trimmed)) return null;
  return trimmed;
}

function defaultSlot(template: typeof DEFAULT_SLOTS[number], project?: string): MemorySlot {
  const ts = nowIso();
  return { ...template, ...(project ? { project } : {}), createdAt: ts, updatedAt: ts };
}

async function readSlotInScope(
  kv: StateKV,
  label: string,
  scope: SlotScope,
  project?: string,
): Promise<MemorySlot | null> {
  const owner = scope === "project" ? project : undefined;
  const slot = await kv.get<StoredSlot>(scopeKv(scope), slotKey(label, owner));
  if (slot && slot.project === owner) return slot.deleted ? null : { ...slot, label, scope };
  if (!owner) return null;
  const template = DEFAULT_SLOTS.find((s) => s.scope === "project" && s.label === label);
  return template ? defaultSlot(template, owner) : null;
}

async function readSlot(kv: StateKV, label: string, project?: string) {
  const slot = await readSlotInScope(kv, label, "project", project)
    ?? await readSlotInScope(kv, label, "global");
  return { slot, scope: slot?.scope ?? "project" };
}

function writeSlot(kv: StateKV, slot: MemorySlot) {
  return kv.set(scopeKv(slot.scope), slotKey(slot.label, slot.project), slot);
}

function validateScope(raw: unknown): SlotScope | null {
  if (raw === undefined || raw === null) return "project";
  if (raw === "project" || raw === "global") return raw;
  return null;
}

function validateSizeLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null) return DEFAULT_SIZE_LIMIT;
  if (typeof raw !== "number") return null;
  if (!Number.isInteger(raw) || raw < 1 || raw > 20000) return null;
  return raw;
}

async function seedDefaults(kv: StateKV): Promise<void> {
  for (const template of DEFAULT_SLOTS) {
    await withSlotLock(template.label, undefined, async () => {
      const existing = await kv.get<StoredSlot>(scopeKv(template.scope), slotKey(template.label));
      if (!existing) await writeSlot(kv, defaultSlot(template));
    });
  }
}

async function listSlots(kv: StateKV, project?: string): Promise<MemorySlot[]> {
  const [local, global] = await Promise.all([
    kv.list<StoredSlot>(KV.slots),
    kv.list<StoredSlot>(KV.globalSlots),
  ]);
  const slots = new Map<string, MemorySlot>();
  for (const slot of global) if (!slot.deleted && slot.project === undefined) slots.set(slot.label, slot);
  const stored = new Set<string>();
  for (const slot of local) {
    if (slot.project !== project) continue;
    stored.add(slot.label);
    if (!slot.deleted) slots.set(slot.label, slot);
  }
  if (project) {
    for (const template of DEFAULT_SLOTS) {
      if (template.scope === "project" && !stored.has(template.label)) slots.set(template.label, defaultSlot(template, project));
    }
  }
  return Array.from(slots.values()).sort((a, b) => a.label.localeCompare(b.label));
}

export async function listPinnedSlots(kv: StateKV, project?: string): Promise<MemorySlot[]> {
  const slots = await listSlots(kv, projectName(project));
  return slots.filter((slot) => slot.pinned && slot.content.trim().length > 0);
}

export function renderPinnedContext(slots: MemorySlot[]): string {
  if (slots.length === 0) return "";
  const lines: string[] = ["# agentmemory pinned slots", ""];
  for (const slot of slots) {
    lines.push(`## ${slot.label}`);
    lines.push(slot.content.trim());
    lines.push("");
  }
  return lines.join("\n");
}

export function registerSlotsFunctions(sdk: ISdk, kv: StateKV): void {
  void seedDefaults(kv).catch((err) => {
    logger.warn("slot defaults seed failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  sdk.registerFunction(
    "mem::slot-list",
    async (data?: { project?: string }) => {
      const slots = await listSlots(kv, projectName(data?.project));
      return { success: true, slots };
    },
  );

  sdk.registerFunction(
    "mem::slot-get",
    async (data: { label?: string; project?: string }) => {
      const label = validateLabel(data?.label);
      if (!label) return { success: false, error: "label required (lowercase, starts with letter, [a-z0-9_])" };
      const { slot, scope } = await readSlot(kv, label, projectName(data?.project));
      if (!slot) return { success: false, error: "slot not found" };
      return { success: true, slot, scope };
    },
  );

  sdk.registerFunction(
    "mem::slot-create",
    async (data: {
      label?: string;
      content?: string;
      sizeLimit?: number;
      description?: string;
      pinned?: boolean;
      scope?: SlotScope;
      project?: string;
    }) => {
      const label = validateLabel(data?.label);
      if (!label) return { success: false, error: "label required (lowercase, starts with letter, [a-z0-9_])" };
      const scope = validateScope(data?.scope);
      if (!scope) return { success: false, error: "scope must be 'project' or 'global'" };
      const sizeLimit = validateSizeLimit(data?.sizeLimit);
      if (sizeLimit === null) {
        return { success: false, error: "sizeLimit must be an integer between 1 and 20000" };
      }
      const content = typeof data?.content === "string" ? data.content : "";
      if (content.length > sizeLimit) {
        return { success: false, error: `content exceeds sizeLimit (${content.length} > ${sizeLimit})` };
      }
      const description = typeof data?.description === "string" ? data.description : "";
      const pinned = typeof data?.pinned === "boolean" ? data.pinned : true;
      const cleanProject = scope === "project" ? projectName(data?.project) : undefined;
      return withSlotLock(label, cleanProject, async () => {
        // Duplicate check is scope-local so a project slot can shadow a
        // global slot with the same label — matches the read precedence.
        const existing = await readSlotInScope(kv, label, scope, cleanProject);
        if (existing) return { success: false, error: `slot already exists in ${scope} scope` };
        const ts = nowIso();
        const slot: MemorySlot = {
          label,
          content,
          sizeLimit,
          description,
          pinned,
          readOnly: false,
          scope,
          ...(cleanProject ? { project: cleanProject } : {}),
          createdAt: ts,
          updatedAt: ts,
        };
        await writeSlot(kv, slot);
        await recordAudit(kv, "slot_create", "mem::slot-create", [label], {
          scope,
          project: cleanProject,
          sizeLimit: slot.sizeLimit,
          pinned: slot.pinned,
        });
        return { success: true, slot };
      });
    },
  );

  sdk.registerFunction(
    "mem::slot-append",
    async (data: { label?: string; text?: string; project?: string }) => {
      const label = validateLabel(data?.label);
      if (!label) return { success: false, error: "label required" };
      const text = typeof data?.text === "string" ? data.text : "";
      if (!text) return { success: false, error: "text required" };
      const cleanProject = projectName(data?.project);
      return withSlotLock(label, cleanProject, async () => {
        const { slot, scope } = await readSlot(kv, label, cleanProject);
        if (!slot) return { success: false, error: "slot not found (use mem::slot-create first)" };
        if (slot.readOnly) return { success: false, error: "slot is read-only" };
        const sep = slot.content && !slot.content.endsWith("\n") ? "\n" : "";
        const next = `${slot.content}${sep}${text}`;
        if (next.length > slot.sizeLimit) {
          return {
            success: false,
            error: `append would exceed sizeLimit (${next.length} > ${slot.sizeLimit}). Use mem::slot-replace to compact first.`,
            currentSize: slot.content.length,
            sizeLimit: slot.sizeLimit,
          };
        }
        const updated: MemorySlot = { ...slot, content: next, updatedAt: nowIso() };
        await writeSlot(kv, updated);
        await recordAudit(kv, "slot_append", "mem::slot-append", [label], {
          scope,
          project: cleanProject,
          added: text.length,
          total: next.length,
        });
        return { success: true, slot: updated, size: next.length };
      });
    },
  );

  sdk.registerFunction(
    "mem::slot-replace",
    async (data: { label?: string; content?: string; project?: string }) => {
      const label = validateLabel(data?.label);
      if (!label) return { success: false, error: "label required" };
      const content = data?.content;
      if (typeof content !== "string") return { success: false, error: "content required (string)" };
      const cleanProject = projectName(data?.project);
      return withSlotLock(label, cleanProject, async () => {
        const { slot, scope } = await readSlot(kv, label, cleanProject);
        if (!slot) return { success: false, error: "slot not found (use mem::slot-create first)" };
        if (slot.readOnly) return { success: false, error: "slot is read-only" };
        if (content.length > slot.sizeLimit) {
          return {
            success: false,
            error: `content exceeds sizeLimit (${content.length} > ${slot.sizeLimit})`,
            sizeLimit: slot.sizeLimit,
          };
        }
        const updated: MemorySlot = { ...slot, content, updatedAt: nowIso() };
        await writeSlot(kv, updated);
        await recordAudit(kv, "slot_replace", "mem::slot-replace", [label], {
          scope,
          project: cleanProject,
          before: slot.content.length,
          after: content.length,
        });
        return { success: true, slot: updated, size: content.length };
      });
    },
  );

  sdk.registerFunction(
    "mem::slot-delete",
    async (data: { label?: string; project?: string }) => {
      const label = validateLabel(data?.label);
      if (!label) return { success: false, error: "label required" };
      const cleanProject = projectName(data?.project);
      return withSlotLock(label, cleanProject, async () => {
        const { slot, scope } = await readSlot(kv, label, cleanProject);
        if (!slot) return { success: false, error: "slot not found" };
        if (slot.readOnly) return { success: false, error: "slot is read-only" };
        const template = DEFAULT_SLOTS.find(s => s.scope === scope && s.label === label);
        if (template) {
          // A missing key means first use. Keep only an empty marker so a
          // deleted default stays absent even after reflection or a restart.
          const marker: StoredSlot = { ...defaultSlot(template, slot.project), pinned: false, deleted: true };
          await writeSlot(kv, marker);
        } else {
          await kv.delete(scopeKv(scope), slotKey(label, slot.project));
        }
        await recordAudit(kv, "slot_delete", "mem::slot-delete", [label], {
          scope,
          project: cleanProject,
          size: slot.content.length,
        });
        return { success: true };
      });
    },
  );

  sdk.registerFunction(
    "mem::slot-reflect",
    async (data: { sessionId?: string; maxObservations?: number; project?: string }) => {
      if (!data?.sessionId || typeof data.sessionId !== "string") {
        return { success: false, error: "sessionId required" };
      }
      const session = await kv.get<{ project?: string }>(KV.sessions, data.sessionId);
      const project = projectName(session?.project);
      const requested = projectName(data.project);
      if (requested && requested !== project) {
        return { success: false, error: "project does not match the stored session" };
      }
      const max =
        typeof data.maxObservations === "number" &&
        Number.isInteger(data.maxObservations) &&
        data.maxObservations > 0
          ? Math.min(200, data.maxObservations)
          : 50;
      const observations = await kv.list<CompressedObservation>(
        KV.observations(data.sessionId),
      );
      if (observations.length === 0) {
        return { success: true, applied: 0, reason: "no observations for session" };
      }
      const recent = observations
        .slice()
        .sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""))
        .slice(0, max);

      const pendingLines: string[] = [];
      const patternCounts = new Map<string, number>();
      const files = new Set<string>();
      for (const obs of recent) {
        const title = (obs.title || "").toLowerCase();
        const narrative = (obs.narrative || "").toLowerCase();
        if (narrative.includes("todo") || title.includes("todo")) {
          pendingLines.push(`- ${obs.title || obs.id}`);
        }
        if (obs.type === "error") {
          patternCounts.set("errors", (patternCounts.get("errors") ?? 0) + 1);
        }
        if (obs.type === "command_run") {
          patternCounts.set("commands", (patternCounts.get("commands") ?? 0) + 1);
        }
        if (obs.files) for (const f of obs.files) files.add(f);
      }

      let applied = 0;

      if (pendingLines.length > 0) {
        const pendingApplied = await withSlotLock("pending_items", project, async () => {
          const slot = await readSlotInScope(kv, "pending_items", "project", project);
          if (!slot || slot.readOnly) return false;
          const already = new Set(slot.content.split("\n"));
          const fresh = pendingLines.filter((line) => !already.has(line));
          if (fresh.length === 0) return false;
          const sep = slot.content && !slot.content.endsWith("\n") ? "\n" : "";
          const next = `${slot.content}${sep}${fresh.join("\n")}`;
          const truncated = truncateAtLineBoundaryFromEnd(next, slot.sizeLimit);
          await writeSlot(kv, {
            ...slot,
            content: truncated,
            updatedAt: nowIso(),
          });
          return true;
        });
        if (pendingApplied) applied++;
      }

      if (patternCounts.size > 0) {
        const patternsApplied = await withSlotLock("session_patterns", project, async () => {
          const slot = await readSlotInScope(kv, "session_patterns", "project", project);
          if (!slot || slot.readOnly) return false;
          const summary = [
            `last reflection: ${nowIso()}`,
            ...Array.from(patternCounts.entries()).map(
              ([kind, count]) => `- ${kind}: ${count} in last ${recent.length} observations`,
            ),
          ].join("\n");
          const next = truncateAtLineBoundaryFromStart(summary, slot.sizeLimit);
          await writeSlot(kv, {
            ...slot,
            content: next,
            updatedAt: nowIso(),
          });
          return true;
        });
        if (patternsApplied) applied++;
      }

      if (files.size > 0) {
        const ctxApplied = await withSlotLock("project_context", project, async () => {
          const slot = await readSlotInScope(kv, "project_context", "project", project);
          if (!slot || slot.readOnly) return false;
          const already = slot.content;
          const fresh = Array.from(files)
            .filter((f) => !already.includes(f))
            .slice(0, 20);
          if (fresh.length === 0) return false;
          const header =
            already.length === 0 ? "Files touched in recent sessions:" : "";
          const sep = already && !already.endsWith("\n") ? "\n" : "";
          const nextRaw = `${already}${sep}${header ? header + "\n" : ""}${fresh
            .map((f) => `- ${f}`)
            .join("\n")}`;
          const next = truncateAtLineBoundaryFromEnd(nextRaw, slot.sizeLimit);
          await writeSlot(kv, {
            ...slot,
            content: next,
            updatedAt: nowIso(),
          });
          return true;
        });
        if (ctxApplied) applied++;
      }

      if (applied > 0) {
        await recordAudit(kv, "slot_reflect", "mem::slot-reflect", [data.sessionId], {
          project,
          observationCount: recent.length,
          slotsUpdated: applied,
        });
      }

      return { success: true, applied, observationsReviewed: recent.length };
    },
  );
}
