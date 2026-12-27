const DEFAULT_TIMEOUT_MS = 120_000;
// Larger delays overflow Node's timer and can expire almost immediately.
const MAX_TIMEOUT_MS = 2_147_483_647;

export function importTimeoutMs(raw: string | undefined, warn: (message: string) => void): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_TIMEOUT_MS;

  const ms = Number(value);
  if (/^\d+$/.test(value) && ms >= 1 && ms <= MAX_TIMEOUT_MS) return ms;

  warn(`AGENTMEMORY_IMPORT_TIMEOUT_MS must be a whole number from 1 to ${MAX_TIMEOUT_MS}. Using ${DEFAULT_TIMEOUT_MS}ms.`);
  return DEFAULT_TIMEOUT_MS;
}
