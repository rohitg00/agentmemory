import "tsx/esm";

const { normalizeLessonSourceIds } = await import("../../src/functions/lessons.ts");
const { scrubImportText } = await import("../../src/functions/privacy.ts");
const { fingerprintId } = await import("../../src/state/schema.ts");

// Never rewrite a key or ownership field during redaction.
function clean(value, limit = 4096) {
  return typeof value === "string" && Buffer.byteLength(value) <= limit &&
    value.isWellFormed() && scrubImportText(value) === value;
}

export function label(value, limit) {
  return clean(value, limit) && value !== "" && value.trim() === value && !/[\r\n\t]/.test(value);
}

export function timestamp(value) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

async function target(kind, id, lookup, includeHistory = false) {
  if (!label(id, 512)) return null;
  const row = await lookup(kind, id);
  if (row?.id !== id || row.deleted) return null;
  if (row.forgetAfter !== undefined && (!timestamp(row.forgetAfter) || Date.parse(row.forgetAfter) <= Date.now())) return null;
  if (kind === "memories" && includeHistory && row.isLatest === false) return row;
  if (row.isLatest === false) return null;
  if (kind === "sessions") return label(row.project) && row.project !== "*" ? row : null;
  if (kind === "memories") return row.isLatest === true ? row : null;
  const owner = await target("sessions", row.sessionId, lookup);
  return owner && owner.project === row.captureProject && owner.agentId === row.agentId ? row : null;
}

async function commit(row, lookup) {
  const { sha, sessionIds, linkedAt, files } = row;
  if (!/^[a-f0-9]{7,64}$/i.test(sha) || !timestamp(linkedAt) ||
      !Array.isArray(sessionIds) || !sessionIds.length || new Set(sessionIds).size !== sessionIds.length) return null;
  // A partial link changes the owner inferred at native startup.
  let owner;
  for (const id of sessionIds) {
    const session = await target("sessions", id, lookup);
    if (!session || (owner && (owner.project !== session.project || owner.agentId !== session.agentId))) return null;
    owner = session;
  }
  const link = { sha, shortSha: sha.slice(0, 7), sessionIds, linkedAt };
  for (const field of ["branch", "repo", "author", "authoredAt"]) {
    if (label(row[field])) link[field] = row[field];
  }
  if (Array.isArray(files) && files.length <= 1000 && files.every(file => label(file))) link.files = files;
  return link;
}

async function facet(row, lookup) {
  const { id, targetType, targetId, dimension, value, createdAt } = row;
  if (!/^fct_.+/.test(id) || !label(dimension) || !label(value) || !timestamp(createdAt) || !label(targetId, 512)) return null;
  const kind = targetType === "memory" && /^mem_.+/.test(targetId) ? "memories"
    : targetType === "observation" && /^obs_.+/.test(targetId) ? "observations" : null;
  if (!kind || !await target(kind, targetId, lookup, true)) return null;
  return { id, targetType, targetId, dimension, value, createdAt };
}

async function lesson(row, lookup) {
  const { id, project, content, context, confidence, reinforcements, tags, createdAt, updatedAt, decayRate } = row;
  if (row.source !== "manual" || (project !== undefined && (!label(project) || project === "*")) ||
      !clean(content, 65536) || !content.trim() || content !== content.trim() ||
      id !== fingerprintId("lsn_v1", JSON.stringify([project, content.toLowerCase()])) ||
      (row.deleted !== undefined && typeof row.deleted !== "boolean")) return null;
  const sourceIds = normalizeLessonSourceIds(row.sourceIds);
  if (!sourceIds || !sourceIds.every(item => label(item))) return null;
  const identity = { id, content, source: "manual", sourceIds };
  if (project !== undefined) identity.project = project;
  // Tombstones must survive missing evidence so a retry cannot revive deleted text.
  if (row.deleted) return { ...identity, deleted: true };
  if (row.supersededBy !== undefined || !clean(context, 65536) ||
      !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
      !Number.isSafeInteger(reinforcements) || reinforcements < 0 ||
      !Number.isFinite(decayRate) || decayRate < 0 || decayRate > 1 ||
      !Array.isArray(tags) || tags.length > 100 || !tags.every(tag => label(tag, 256)) ||
      !timestamp(createdAt) || !timestamp(updatedAt)) return null;
  for (const source of sourceIds) {
    // Client session IDs can be arbitrary. Only unmatched opaque evidence is independent of a session.
    const kind = source.startsWith("mem_") ? "memories" : source.startsWith("obs_") ? "observations" : "sessions";
    const evidence = await target(kind, source, lookup);
    if (!evidence && kind === "sessions" && !/^sess?_/.test(source)) continue;
    if (!evidence || (evidence.captureProject ?? evidence.project) !== project) return null;
  }
  const result = { ...identity, context, confidence, reinforcements, tags, createdAt, updatedAt, decayRate };
  for (const field of ["lastReinforcedAt", "lastDecayedAt"]) {
    if (timestamp(row[field])) result[field] = row[field];
  }
  return result;
}

export async function extraRecord(kind, key, row, lookup) {
  if (!label(key, 512) || !row || row.agentId !== undefined) return null;
  if (kind === "lessons" && key === row.id) return lesson(row, lookup);
  if (row.project !== undefined || row.deleted) return null;
  if (kind === "commits" && key === row.sha) return commit(row, lookup);
  if (kind === "facets" && key === row.id) return facet(row, lookup);
  return null;
}
