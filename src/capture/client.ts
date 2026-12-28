import { setTimeout as delay } from "node:timers/promises";
import { appendSpool, drainInProgress, drainSpool, parseSentMark, reconcileSent, retainSentOutcome, sendOutcome, spoolDir, spoolPolicy, spoolSummary, type Delivery, type SentMark, type SpoolRecord } from "./spool.js";
import { versionedPrompt } from "./event-id.js";
import { scrubRecord, stripPrivateData } from "../functions/privacy.js";

export function cleanCapture(value: unknown): unknown {
  if (typeof value === "string") {
    try { return JSON.stringify(cleanCapture(JSON.parse(value))); } catch { return stripPrivateData(value); }
  }
  if (Array.isArray(value)) return value.map(cleanCapture);
  if (value && typeof value === "object") return scrubRecord(Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /(?:password|passwd|secret|token|credential|authorization|apikey|secretkey|privatekey|accesskey)$/i.test(key.replace(/[_-]/g, "")) ? "[REDACTED_SECRET]" : cleanCapture(item),
  ])), { scrubKeys: true });
  return value;
}

export const RECOVERY_WARNING = "AgentMemory acknowledged the capture but could not save its recovery copy. Check spool storage and AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES.";

export async function retainLiveCapture(url: string, eventId: string, body: Record<string, unknown>, mark: SentMark, dir = spoolDir()): Promise<boolean> {
  const save = () => retainSentOutcome(url, eventId, body, mark, { dir });
  let saved = save();
  if (saved === "failed" && drainInProgress(url, dir)) {
    // The active drain still owns its claimed bytes. Retry only the local write once it releases them.
    for (let i = 0; i < 40 && drainInProgress(url, dir); i++) await delay(50);
    saved = save();
  }
  return saved === "retained" || (saved === "skipped" && !spoolPolicy().enabled);
}

type Response = { status: number; body: unknown };
export function createCapture(
  url: string,
  post: (body: Record<string, unknown>) => Promise<Response>,
  canReplay?: (body: Record<string, unknown>) => Promise<boolean>,
) {
  const pending = new Set<Promise<unknown>>();
  let draining: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let error: string | undefined;

  async function send(record: Pick<SpoolRecord, "eventId" | "body">): Promise<Delivery> {
    // These adapters can post only to /observe. Keep a shared Codex
    // prompt for its hook, the local daemon or the capture CLI.
    if (versionedPrompt(record.eventId, record.body)) return { outcome: "retry-record", mark: null };
    const result = await post(record.body);
    const outcome = sendOutcome(result.status, result.body, { ...record.body, eventId: record.eventId });
    const mark = outcome === "delivered" || outcome === "duplicate" ? parseSentMark(result.body) : null;
    if (mark) reconcileSent(url, mark.bootId);
    return { outcome, mark };
  }
  function track(work: Promise<unknown>) {
    const safe = work.catch(() => { error = "Capture spool is unavailable; check disk space and permissions."; });
    pending.add(safe);
    void safe.finally(() => pending.delete(safe));
    return safe;
  }
  function replay() {
    if (stopped || draining) return draining;
    draining = track(drainSpool(url, send, {
      maxRecords: 100, deadlineMs: 600, eligible: canReplay && (record => canReplay(record.body)),
    })).finally(() => { draining = undefined; });
    return draining;
  }
  return {
    enqueue(body: Record<string, unknown> & { eventId: string }) {
      track((async () => {
        const { outcome, mark } = await send({ eventId: body.eventId, body });
        if (mark && !(await retainLiveCapture(url, body.eventId, body, mark))) error = RECOVERY_WARNING;
        if (outcome === "retry" || outcome === "retry-record") {
          const result = appendSpool(url, body.eventId, body, "client-delivery-failed");
          if (!result.spooled) error = "Capture could not be queued; check /agentmemory-status.";
        } else if (outcome === "rejected") error = "Capture was rejected; check the daemon URL and credentials.";
      })());
    },
    start() {
      stopped = false;
      if (!timer) { timer = setInterval(replay, 10_000); timer.unref(); }
      void replay();
    },
    replay,
    async flush() { await Promise.allSettled([...pending]); await replay(); },
    stop() { stopped = true; clearInterval(timer); timer = undefined; },
    status() { return { ...spoolSummary(url), error }; },
  };
}
