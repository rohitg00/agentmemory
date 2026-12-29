import { existsSync } from "node:fs";
import { drainSpool, endpointSpoolDir, observePath, parseSentMark, sendOutcome, spoolPolicy, spoolSummary, type DrainResult, type SpoolRecord, type SpoolSummary } from "../capture/spool.js";
import { isLoopbackUrl, secretTransportAllowed } from "../secret-store.js";
import { CURL_AUTH_HEADER } from "../functions/status.js";
import type { pendingPromptSelector } from "./import-conversations.js";

interface CaptureCommandOptions {
  base: string;
  args: string[];
  secret?: string;
  dirs?: string[];
  log?: (line: string) => void;
}

function headers(secret?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (secret) h["Authorization"] = `Bearer ${secret}`;
  return h;
}

// This is a guarded retry of an existing hook delivery. Never submit a
// recovery flag, the old mask or an arbitrary transcript to the worker.
export async function recoverPendingPrompts(
  base: string, secret: string | undefined, dirs: string[] | undefined, request: typeof fetch,
  plan: Awaited<ReturnType<typeof pendingPromptSelector>>,
) {
  if (!secret?.trim()) throw new Error("No local AgentMemory credential. Check the selected server and its credentials.");
  if (/[?#]/.test(base)) throw new Error("Use the local daemon URL without a query or fragment.");
  const policy = spoolPolicy();
  if (!policy.enabled) throw new Error("Enable the capture spool before recovery.");
  let matched = 0, confirmed = 0;
  for (const dir of dirs?.length ? dirs : [undefined]) {
    const result = await drainSpool(base, async record => {
      try {
        const res = await request(`${base}/agentmemory/codex/observe`, {
          method: "POST", redirect: "error", headers: headers(secret),
          body: JSON.stringify(record.body), signal: AbortSignal.timeout(10_000),
        });
        const reply = await res.json();
        const mark = parseSentMark(reply);
        // A pending or retrying response alone must not consume the old copy.
        if (!mark || reply.eventId !== record.eventId || reply.state !== "completed" || reply.deleted ||
            typeof reply.observationId !== "string" || !plan.confirms(record.eventId, reply.observationId, reply.status === "duplicate")) return "retry-record";
        if (res.status === 201 && reply.status === "accepted") return { outcome: "delivered", mark };
        if (res.status === 200 && reply.status === "duplicate") return { outcome: "duplicate", mark };
        return "retry-record";
      } catch {
        // Spool errors are persisted. Do not expose network or response text.
        return "retry";
      }
    }, {
      dir, policy, recoverPrompt(record) {
        const prompt = plan.select(record);
        if (prompt !== undefined) matched++;
        return prompt ?? undefined;
      },
    });
    if (result.error || result.skipped === "locked") throw new Error("Recovery incomplete. Check the queue and retry.");
    confirmed += result.delivered + result.duplicates;
  }
  if (!matched) throw new Error("No matching masked prompts in the local queue.");
  return { dryRun: false, matched, confirmed };
}

async function serverCapture(base: string, secret?: string): Promise<unknown> {
  try {
    const res = await fetch(`${base}/agentmemory/capture?limit=20`, {
      redirect: "error",
      headers: headers(secret),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return await res.json();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runCaptureCommand(options: CaptureCommandOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const json = options.args.includes("--json");
  const drain = options.args.includes("--drain");
  const output: Record<string, unknown> = {};
  const from = options.args.indexOf("--from-url");
  let spoolUrl = options.base;
  if (from >= 0) {
    const value = options.args[from + 1] ?? "";
    let source: URL | undefined;
    try { source = new URL(value); } catch {}
    // The old HTTP address identifies a file only. Never use it as a request destination.
    if (!source || !/^http:\/\//i.test(value) || source.username || source.password || /[?#\s]/.test(value) ||
        isLoopbackUrl(value) || source.hostname === "0.0.0.0" || options.args.lastIndexOf("--from-url") !== from ||
        !secretTransportAllowed(options.base) || process.env.AGENTMEMORY_URL?.replace(/\/+$/, "") !== options.base) {
      const error = "Set AGENTMEMORY_URL to the new HTTPS or loopback endpoint and pass --from-url once with the old remote HTTP address, without credentials, query or fragment.";
      log(json ? JSON.stringify({ error }) : error);
      return 1;
    }
    spoolUrl = value;
  }
  const [dir, ...earlierDirs] = options.dirs?.length ? options.dirs : [undefined];
  const policy = spoolPolicy();
  if (from >= 0 && drain && !policy.enabled) {
    const error = "Enable AGENTMEMORY_CAPTURE_SPOOL before moving recovery copies.";
    log(json ? JSON.stringify({ error }) : error);
    return 1;
  }

  let status: { requestedAt: number; response: Promise<unknown> } | undefined;
  const readStatus = () => {
    status = { requestedAt: Date.now(), response: serverCapture(options.base, options.secret) };
    return status.response;
  };
  const currentStatus = () => status?.response ?? readStatus();

  const drainDir = (target?: string, scoped = false): Promise<DrainResult> =>
    drainSpool(spoolUrl, async (record: SpoolRecord) => {
      status = undefined;
      const body = { ...record.body, eventId: record.eventId };
      const res = await fetch(`${options.base}/agentmemory${observePath(body)}`, {
        redirect: "error",
        method: "POST",
        headers: headers(options.secret),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text().catch(() => "");
      const outcome = sendOutcome(res.status, text, body);
      if (outcome === "delivered" || outcome === "duplicate") {
        let mark = null;
        try {
          mark = parseSentMark(JSON.parse(text));
        } catch {}
        if (mark) return { outcome, mark };
      }
      return outcome;
    }, {
      dir: target, policy, replayRetained: from >= 0,
      recovery: { url: options.base, dir: scoped ? target : dir },
      // A shared port can identify several daemons. Only confirm copies from this boot.
      ...(scoped || from >= 0
        ? { readCaptureStatus: readStatus }
        : { readCaptureStatus: currentStatus, releaseOnlyThrough: status?.requestedAt ?? Date.now() }),
    });

  const earlier: Array<{ drain?: DrainResult; spool: SpoolSummary }> = [];
  if (drain) output["drain"] = await drainDir(dir);
  for (const target of earlierDirs) {
    const drained = drain ? await drainDir(target) : undefined;
    earlier.push({ drain: drained, spool: spoolSummary(spoolUrl, { dir: target }) });
  }
  const scoped: typeof earlier = [];
  if (from < 0 && secretTransportAllowed(spoolUrl)) {
    for (const root of [dir, ...earlierDirs]) {
      const target = endpointSpoolDir(spoolUrl, root);
      if (!existsSync(target)) continue;
      const drained = drain ? await drainDir(target, true) : undefined;
      scoped.push({ drain: drained, spool: spoolSummary(spoolUrl, { dir: target }) });
    }
  }
  if (scoped.length) output["endpointSpools"] = scoped;
  output["spool"] = spoolSummary(spoolUrl, { dir });
  if (earlier.length > 0) output["earlierSpools"] = earlier;
  output["server"] = await currentStatus();

  if (json) {
    log(JSON.stringify(output, null, 2));
    return 0;
  }

  const drainLine = (d: DrainResult): string =>
    d.skipped
      ? `Drain skipped: ${d.skipped === "locked" ? "another drain is running" : "nothing to send"}`
      : `Drained ${d.claimed}: ${d.delivered} stored, ${d.duplicates} already stored, ${d.rejected} rejected, ${d.expired} expired, ${d.remaining} still waiting${d.error ? ` (${d.error})` : ""}`;

  const spool = output["spool"] as SpoolSummary;
  if (drain) log(drainLine(output["drain"] as DrainResult));
  log(`Local spool: ${spool.enabled ? `${spool.records} waiting, ${spool.bytes} bytes` : "off (AGENTMEMORY_CAPTURE_SPOOL=false)"}`);
  log(`  file: ${spool.path}`);
  if (spool.promptPath) log(`  Codex prompt file: ${spool.promptPath}`);
  if (spool.retained) log(`  retained for recovery: ${spool.retained}`);
  log(`  limits: ${spool.maxBytes} bytes, ${spool.maxAgeHours} h`);
  log(`  totals: ${spool.stats.spooled} spooled, ${spool.stats.delivered} delivered, ${spool.stats.duplicates} duplicates, ${spool.stats.dropped} dropped, ${spool.stats.expired} expired`);
  if (spool.stats.lastDrainAt) log(`  last drain: ${spool.stats.lastDrainAt}`);
  if (spool.unreadable) log(`  unreadable spool files kept for retry: ${spool.unreadable}`);
  if (spool.stats.lastDropAt) log(`  last drop: ${spool.stats.lastDropAt} (${spool.stats.lastDropReason ?? "unknown"})`);
  for (const item of [...earlier, ...scoped]) {
    const label = scoped.includes(item) ? "Endpoint spool folder" : "Earlier spool folder";
    log(`${label}: ${item.spool.records} waiting, ${item.spool.bytes} bytes`);
    log(`  file: ${item.spool.path}`);
    if (item.spool.promptPath) log(`  Codex prompt file: ${item.spool.promptPath}`);
    if (item.spool.retained) log(`  retained for recovery: ${item.spool.retained}`);
    if (item.drain) log(`  ${drainLine(item.drain)}`);
  }

  const server = output["server"] as {
    error?: string;
    capture?: { inbox?: { pending: number; retrying: number; dead: number; lastError: string | null } | null; sinceStart?: Record<string, number> } | null;
    items?: Array<{ eventId: string; status: string; attempts: number; lastError?: string; preview?: string }>;
  };
  if (server.error) {
    log(`Server: unreachable at ${options.base} (${server.error})`);
    return 0;
  }
  const inbox = server.capture?.inbox;
  log(`Server inbox: ${inbox ? `${inbox.pending} pending, ${inbox.retrying} retrying, ${inbox.dead} dead letters` : "unknown"}`);
  if (inbox?.lastError) log(`  last error: ${inbox.lastError}`);
  for (const item of server.items ?? []) {
    log(`  ${item.status.padEnd(8)} ${item.eventId} attempts=${item.attempts} ${item.preview ?? ""}`);
  }
  if (inbox && inbox.dead > 0) {
    log(`Retry dead letters: curl -X POST ${options.base}/agentmemory/capture/retry ${CURL_AUTH_HEADER} -H "Content-Type: application/json" -d '{"all":true}'`);
  }
  return 0;
}
