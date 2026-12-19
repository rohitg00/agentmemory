export type RejectedEntityReason = "identifier" | "sentinel" | "number" | "flag";

export type RejectedEntityCounts = Partial<Record<RejectedEntityReason, number>>;

const ID_PREFIX = "[a-z]+(?:_[a-z]+)*";
// generateId(): obs_mxnu1q7n_0f3a9c2b7d1e
const GENERATED_ID = new RegExp(`^${ID_PREFIX}_([a-z0-9]{8})_[0-9a-f]{12}$`, "i");
// ses_mxnu1q7n, mem_mu1x3tmb. Without the digit, function names such as
// get_messages would match.
const PREFIXED_TIMESTAMP_ID = new RegExp(`^${ID_PREFIX}_((?=[a-z]*\\d)[a-z0-9]{8})$`, "i");
// Kanban task ids: t_544d1c28
const PREFIXED_HEX_ID = new RegExp(`^${ID_PREFIX}_(?=[a-f]*\\d)[0-9a-f]{8,}$`, "i");
// Session ids such as mwgyxxpksuva7a
const BARE_TIMESTAMP_ID = /^((?=[a-z]*\d)[a-z0-9]{12,24})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX = /^[0-9a-f]{32,}$/i;
// Bare null, none and noop stay: they name real things.
const SENTINEL = /^(?:silent|n\/a|\[(?:silent|noop|none|null|n\/a)\])$/i;
// At least one digit, so "." and ".." stay.
const NUMBER = /^(?=.*\d)[\d\s.,:_+-]+$/;
const VERSION = /^v?\d+(?:\.\d+){1,3}(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;
const CLI_FLAG = /^--?[a-z][\w-]*(?:=\S*)?$/i;
// Two or more name characters: CI=1 goes, E=mc2 stays.
const ENV_ASSIGNMENT = /^[A-Z_][A-Z0-9_]+=\S*$/;
// Punctuation around a word in a label, as in "Kanban task (t_544d1c28)".
// Stripped with loops: an unanchored regex rescans long punctuation runs.
const LEADING_WRAP = new Set("([{<\"'`");
const TRAILING_WRAP = new Set(")]}>\"'`,.;:!?");

function stripWrapping(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && LEADING_WRAP.has(word[start])) start++;
  while (end > start && TRAILING_WRAP.has(word[end - 1])) end--;
  return word.slice(start, end);
}

// agentmemory stores start in 2026, so older timestamps are words such as
// kernel32 (2020-09) rather than ids.
const ID_EPOCH_MIN = Date.UTC(2025, 0, 1);
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

// Ids built from Date.now().toString(36) start with 8 characters that
// decode to a recent time. Checking that keeps names such as nf_resnet50.
function isBase36Timestamp(chars: string): boolean {
  const ms = parseInt(chars.slice(0, 8), 36);
  return ms >= ID_EPOCH_MIN && ms <= Date.now() + ONE_YEAR_MS;
}

function isIdentifier(token: string): boolean {
  if (UUID.test(token) || LONG_HEX.test(token) || PREFIXED_HEX_ID.test(token)) {
    return true;
  }
  const stamped =
    GENERATED_ID.exec(token) ??
    PREFIXED_TIMESTAMP_ID.exec(token) ??
    BARE_TIMESTAMP_ID.exec(token);
  return stamped !== null && isBase36Timestamp(stamped[1]);
}

// `type` is the graph node type. File names come from tool input, so a file
// named 404 or 1.2.3 is kept.
export function rejectedEntityReason(
  name: string,
  type?: string,
): RejectedEntityReason | null {
  const trimmed = name.trim();
  // Labels such as "Kanban task t_544d1c28" mirror the id node.
  const words = trimmed.split(/\s+/).map(stripWrapping);
  if (words.some(isIdentifier)) return "identifier";
  if (SENTINEL.test(trimmed)) return "sentinel";
  if (type !== "file" && (NUMBER.test(trimmed) || VERSION.test(trimmed))) {
    return "number";
  }
  if (CLI_FLAG.test(trimmed) || ENV_ASSIGNMENT.test(trimmed)) return "flag";
  return null;
}

export function countRejectedEntity(
  counts: RejectedEntityCounts,
  reason: RejectedEntityReason,
): void {
  counts[reason] = (counts[reason] ?? 0) + 1;
}

export function mergeRejectedEntityCounts(
  ...all: RejectedEntityCounts[]
): RejectedEntityCounts {
  const merged: RejectedEntityCounts = {};
  for (const counts of all) {
    for (const [reason, n] of Object.entries(counts) as [RejectedEntityReason, number][]) {
      merged[reason] = (merged[reason] ?? 0) + n;
    }
  }
  return merged;
}
