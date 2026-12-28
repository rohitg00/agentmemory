import { request } from "node:http";
import { text } from "node:stream/consumers";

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

// Node fetch can time out waiting for headers after five minutes even if the
// caller allows longer. Use the same cancellation signal through the body.
export function postLongImport(
  base: string, headers: Record<string, string>, body: Record<string, unknown>, signal: AbortSignal,
): Promise<Pick<Response, "ok" | "status" | "text">> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}/agentmemory/replay/import-jsonl`, { method: "POST", headers, signal }, res => {
      const status = res.statusCode ?? 0;
      resolve({ status, ok: status >= 200 && status < 300, text: () => text(res) });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
