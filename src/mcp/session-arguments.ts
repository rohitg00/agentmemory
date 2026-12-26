import { agentIdFilter } from "../utils/utf16.js";
import { decodeCursor } from "../state/list-query.js";

export function parseSessionArguments(args: Record<string, unknown>): Record<string, string> {
  const limit = args.limit === undefined ? 20 : args.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw new Error("limit must be a positive integer");
  }
  const query: Record<string, string> = { limit: String(Math.min(limit, 100)) };
  for (const field of ["project", "agentId", "cursor"] as const) {
    const raw = args[field];
    if (raw === undefined) continue;
    const value = field === "agentId" ? agentIdFilter(raw) : typeof raw === "string" ? raw.trim() : undefined;
    if (field === "cursor" && value === "") continue;
    if (!value) throw new Error(`${field} must be a non-empty string`);
    query[field] = value;
  }
  if (query.cursor) {
    const position = decodeCursor(query.cursor);
    if (!position || typeof position.key !== "string" || typeof position.id !== "string") {
      throw new Error("cursor must be a session continuation token");
    }
  }
  return query;
}
