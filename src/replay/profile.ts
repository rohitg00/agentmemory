export function isRebindSessionId(value: unknown): value is string {
  return typeof value === "string" && /^sess_[0-9a-f]{16}$/.test(value);
}
