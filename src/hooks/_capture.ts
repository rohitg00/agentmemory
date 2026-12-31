import { spawn } from "node:child_process";
import { isCaptureDeniedHere } from "./_capture-paths.js";
import { readHookInput } from "./_input.js";
import { hookCwd, resolveProject } from "./_project.js";
import { isSdkChildContext } from "./sdk-guard.js";
import { codexHookEnabled, hookAgentId, hookAuthHeaders, reportBlockedTransport, reportRejectedLogin, resolveHookEndpoint } from "./_endpoint.js";
import { RECOVERY_WARNING } from "../capture/client.js";
import { codexEvent, deriveEventId, hasHostIdentity, hookSessionId, originalHookSessionId } from "../capture/event-id.js";
import {
  appendSpool,
  drainInProgress,
  drainSpool,
  observePath,
  parseSentMark,
  reconcileSent,
  retainSentOutcome,
  sendOutcome,
  spoolHasRecords,
  spoolPolicy,
  spoolReadDirs,
  type SendOutcome,
  type SentMark,
  type SpoolRecord,
} from "../capture/spool.js";

// Keep capture hooks on one stable bundle, including their redaction and ID rules.
export { scrubHookPrompt, stripPrivateData } from "../functions/privacy.js";
export { BACKFILL_PROMPT_LIMIT, backfillPromptProof, codexHost, internalCodexHost, legacyTurnSlot } from "../capture/event-id.js";
export { captureOutputMax, shouldCaptureTool, truncateCaptureOutput, truncateJson, truncateText } from "./_capture-filter.js";
export { codexHookEnabled, hookAgentId };

const ENDPOINT = resolveHookEndpoint();
export const REST_URL = ENDPOINT.url;
const DRAIN_CHILD_ENV = "AGENTMEMORY_CAPTURE_DRAIN_CHILD";
const DRAIN_MAX_RECORDS = 500;
const DRAIN_DEADLINE_MS = 20_000;
const DRAIN_REQUEST_TIMEOUT_MS = 5000;

export type CaptureOutcome = "delivered" | "duplicate" | "rejected" | "spooled" | "dropped";

export interface ObserveBody {
  hookType: string;
  sessionId: string;
  project: string;
  cwd: string;
  timestamp: string;
  data: unknown;
  eventId?: string;
}

type HookData = Record<string, unknown>;

export async function runCaptureHook(handle: (data: HookData, input: string) => void | Promise<void>): Promise<void> {
  try {
    if (isDrainChild()) {
      await runDrainChild();
      return;
    }
    const payload = await readHookInput();
    if (!payload || isSdkChildContext(payload.data) || isCaptureDeniedHere(payload.data)) return;
    await handle(payload.data, payload.input);
  } catch {
    // A hook failure must not interrupt the host session.
    process.exit(0);
  }
}

export function captureAddress(data: HookData) {
  const cwd = hookCwd(data) || process.cwd();
  return { sessionId: hookSessionId(data, false), project: resolveProject(cwd), cwd };
}

export function turnContext(data: HookData, hook: "prompt_submit" | "stop") {
  const enabled = codexHookEnabled("AGENTMEMORY_CODEX_TURNS");
  const sessionId = hookSessionId(data, enabled);
  const cwd = hookCwd(data) || process.cwd();
  const folder = resolveProject(cwd);
  const project = enabled ? folder.trim() : folder;
  const bound = enabled ? codexEvent(project, sessionId, hook, data) : undefined;
  // A v1 drain may still use the original folder and session spelling.
  const original = bound ? originalHookSessionId(data, enabled) : sessionId;
  return { enabled, sessionId, cwd, project, folder, bound, original };
}

export function sendObservation(body: ObserveBody, timeoutMs: number): void {
  void captureObservation(body, timeoutMs);
  setTimeout(() => process.exit(0), timeoutMs + 500).unref();
}

export function authHeaders(): Record<string, string> {
  return hookAuthHeaders(ENDPOINT);
}

export function transportBlocked(): boolean {
  return reportBlockedTransport(ENDPOINT);
}

export function withEventId(
  body: ObserveBody,
  host: Record<string, unknown>,
  content?: unknown,
  options: { stable?: boolean } = {},
): ObserveBody {
  const source = options.stable || hasHostIdentity(host) ? host : { ...host, timestamp: body.timestamp };
  return {
    ...body,
    eventId: deriveEventId(body.hookType, body.sessionId, source, content ?? body.data),
  };
}

function largeTurn(body: Record<string, unknown>, encoded: string): boolean {
  return Boolean((body.data as { turn_id?: string })?.turn_id) && Buffer.byteLength(encoded) > 256 * 1024;
}

async function post(body: Record<string, unknown>, timeoutMs: number, encoded = JSON.stringify(body)): Promise<{ outcome: SendOutcome; mark: SentMark | null; status: number }> {
  if (transportBlocked()) throw new Error("insecure transport");
  const res = await fetch(`${REST_URL}/agentmemory${observePath(body)}`, {
    redirect: "error",
    method: "POST",
    headers: authHeaders(),
    body: encoded,
    signal: AbortSignal.timeout(isDrainChild() && largeTurn(body, encoded) ? 25_000 : timeoutMs),
  });
  const text = await res.text().catch(() => "");
  if ((res.status === 413 || text.includes("turn_text_too_large")) && String(body.eventId).startsWith("evc_")) {
    process.stderr.write("[agentmemory] Codex turn omitted: input exceeds the capture limit.\n");
  }
  const outcome = sendOutcome(res.status, text, body);
  let mark: SentMark | null = null;
  if (outcome === "delivered" || outcome === "duplicate") {
    try { mark = parseSentMark(JSON.parse(text)); } catch {}
  }
  return { outcome, mark, status: res.status };
}

let warnedRecovery = false;

function keepUntilDurable(eventId: string, body: Record<string, unknown>, mark: SentMark, deadline: number): number {
  const policy = spoolPolicy();
  if (!policy.enabled) return 0;
  const { requeued } = reconcileSent(REST_URL, mark.bootId, { policy });
  const save = () => retainSentOutcome(REST_URL, eventId, body, mark, { policy });
  let saved = save();
  // Hooks allow one lock wait beyond the request timeout. Only retry with time left.
  if (saved === "failed" && Date.now() < deadline) saved = save();
  if (saved !== "retained" && !warnedRecovery) {
    warnedRecovery = true;
    process.stderr.write(`[agentmemory] ${RECOVERY_WARNING}\n`);
  }
  return requeued;
}

function startDrainChild(followUp = false): void {
  if (process.env[DRAIN_CHILD_ENV] === "1") return;
  if (!process.argv[1] || (!followUp && drainInProgress(REST_URL))) return;
  try {
    const child = spawn(process.execPath, [process.argv[1]], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, [DRAIN_CHILD_ENV]: "1" },
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

export async function captureObservation(body: ObserveBody, timeoutMs: number): Promise<CaptureOutcome> {
  if (transportBlocked()) return "dropped";
  const eventId = body.eventId ?? deriveEventId(body.hookType, body.sessionId, null, body.data);
  const agentId = hookAgentId();
  const payload = { ...body, eventId, ...(agentId ? { agentId } : {}) } as unknown as Record<string, unknown>;
  const queue = (reason: string): CaptureOutcome => {
    if (appendSpool(REST_URL, eventId, payload, reason).spooled) return "spooled";
    if (eventId.startsWith("evc_")) process.stderr.write("[agentmemory] Codex turn was not delivered or spooled.\n");
    return "dropped";
  };
  const encoded = JSON.stringify(payload);
  if (largeTurn(payload, encoded) && spoolPolicy().enabled) {
    if (appendSpool(REST_URL, eventId, payload, "large-turn").spooled) {
      // The current drainer may have claimed its last batch before this append.
      startDrainChild(true);
      return "spooled";
    }
    // A full spool (or its smaller non-retained limit) need not mean the daemon is down.
  }
  const deadline = Date.now() + timeoutMs;
  let result: Awaited<ReturnType<typeof post>>;
  try {
    result = await post(payload, timeoutMs, encoded);
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return queue(name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable");
  }
  const { outcome, mark, status } = result;
  reportRejectedLogin(status);
  if (outcome === "retry" || outcome === "retry-record") return queue(status >= 500 ? "server-error" : `http-${status}`);
  const requeued = mark ? keepUntilDurable(eventId, payload, mark, deadline) : 0;
  if (requeued > 0 || spoolReadDirs().some((dir) => spoolHasRecords(REST_URL, dir))) startDrainChild();
  return outcome;
}

export function isDrainChild(): boolean {
  return process.env[DRAIN_CHILD_ENV] === "1";
}

export async function runDrainChild(): Promise<void> {
  for (const dir of spoolReadDirs()) {
    await drainSpool(
      REST_URL,
      (record: SpoolRecord) => post({ ...record.body, eventId: record.eventId }, DRAIN_REQUEST_TIMEOUT_MS),
      { dir, recovery: { url: REST_URL }, maxRecords: DRAIN_MAX_RECORDS, deadlineMs: DRAIN_DEADLINE_MS, waitForDrain: true },
    ).catch(() => undefined);
  }
}
