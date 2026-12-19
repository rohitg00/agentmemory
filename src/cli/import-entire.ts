import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { z } from "zod";
import { stripPrivateData } from "../functions/privacy.js";
import { resolveProject } from "../hooks/_project.js";
import { isLoopbackUrl, secretTransportAllowed } from "../secret-store.js";
import { fingerprintId } from "../state/schema.js";
import type { Memory } from "../types.js";
import { VERSION } from "../version.js";
import { embeddingStatusLabel } from "./embedding-status.js";

export const ENTIRE_IMPORT_HELP = `Usage: agentmemory import entire [options]
       entire agentmemory [options]

Save checkpoint summaries from the current Git repository to a local AgentMemory server.
If configured, the server can send imported text to a cloud embedding provider.
Saved counts confirm storage. Verify search separately.
Requires Entire CLI with checkpoint explain --json support. Existing memories are skipped.

  --dry-run            Preview without contacting AgentMemory
  --require-on-device  Only save with keyword search or local embeddings
  --json               Print JSON (includes full memory previews with --dry-run)
  --limit N            Read up to N recent checkpoints (default 10, max 50)
  --checkpoint ID      Read one full checkpoint ID instead of listing checkpoints
  --project NAME       Override the project used by AgentMemory hooks
  --port N             Local AgentMemory port
  --instance N         Local AgentMemory instance`;

const checkpointId = z.string().regex(/^(?:[a-f0-9]{12}|[0-7][0-9A-HJKMNP-TV-Z]{25})$/);
const listSchema = z.array(z.object({ checkpoint_id: checkpointId }));
const paths = z.array(z.string()).optional();
const checkpointSchema = z.object({
  checkpoint_id: checkpointId,
  partial: z.literal(false).optional(),
  files_touched: paths,
  session_count: z.number().int().nonnegative(),
  sessions: z.array(z.object({
    error: z.never().optional(),
    created_at: z.string().optional(),
    files_touched: paths,
    summary: z.object({
      intent: z.string().optional(),
      outcome: z.string().optional(),
      learnings: z.object({
        repo: z.array(z.string()).optional(),
        workflow: z.array(z.string()).optional(),
        code: z.array(z.object({ finding: z.string() })).optional(),
      }).optional(),
    }).optional(),
  })),
});

type Command = (file: string, args: string[]) => Promise<string>;
const execute = promisify(execFile);

// Only pass the shell settings needed to find the executables and resolve the repository.
const toolEnvKeys = new Set([
  "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA",
  "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
  "XDG_DATA_HOME", "SSH_AUTH_SOCK", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR",
  "GIT_CEILING_DIRECTORIES", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT",
]);

export function checkpointCommandEnv(shellEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(shellEnv).filter(([name]) => toolEnvKeys.has(name.toUpperCase())));
}

async function command(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execute(file, args, { env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    // Child process diagnostics can contain unredacted repository data.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Install " + (file === "entire" ? "Entire CLI" : "Git") + " and make sure it is on PATH.");
    }
    throw new Error(file === "git" ? "Run from a Git repository with commits." :
      "Could not read Entire checkpoints. Check 'entire checkpoint explain --json' in this repository.");
  }
}

async function explain<T>(run: Command, args: string[], schema: z.ZodType<T>): Promise<T> {
  const output = await run("entire", ["checkpoint", "explain", ...args]);
  try {
    return schema.parse(JSON.parse(output));
  } catch {
    throw new Error("Entire returned invalid or incomplete checkpoint data.");
  }
}

function clean(text = ""): string {
  return stripPrivateData(text).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

function isRelativeFile(path: string): boolean {
  return path.length > 0 && path.length <= 512 && !/^(?:[\\/]|[a-z]:)/i.test(path)
    && !path.split(/[\\/]/).includes("..");
}

type CheckpointCommit = { sha: string; date: string; subject: string };

async function checkpointCommits(run: Command, ids: Set<string>): Promise<Map<string, CheckpointCommit>> {
  const commits = new Map<string, CheckpointCommit>();
  if (!ids.size) return commits;

  // A message can mention an ID without recording it. Use Git's parsed trailers to pick the newest match.
  const history = await run("git", [
    "log", "--no-show-signature", "--no-notes", "--fixed-strings", ...Array.from(ids, id => "--grep=" + id),
    "--format=%H%x00%cI%x00%s%x00%(trailers:key=Entire-Checkpoint,valueonly,unfold,separator=%x00)", "HEAD",
  ]);
  for (const row of history.split("\n")) {
    const [sha, date, subject, ...trailers] = row.split("\0");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) continue;
    for (const trailer of trailers) {
      const id = trailer.trim();
      if (ids.has(id) && !commits.has(id)) commits.set(id, { sha, date, subject: clean(subject) });
    }
  }
  return commits;
}

async function readMemory(
  run: Command, id: string, project: string, now: string, commit?: CheckpointCommit,
): Promise<Memory | null> {
  const cp = await explain(run, ["--checkpoint", id, "--json"], checkpointSchema);
  if (cp.checkpoint_id !== id || cp.session_count !== cp.sessions.length) {
    throw new Error("Entire returned a mismatched or incomplete checkpoint for " + id);
  }

  const touched = [...(cp.files_touched ?? []), ...cp.sessions.flatMap(s => s.files_touched ?? [])];
  const files = [...new Set(touched.map(clean).filter(isRelativeFile))].slice(0, 50);

  const lines = new Set<string>();
  for (const { summary } of cp.sessions) {
    if (!summary) continue;
    const learnings = summary.learnings;
    const entries = [
      summary.outcome, summary.intent,
      ...(learnings?.repo ?? []),
      ...(learnings?.workflow ?? []),
      ...(learnings?.code ?? []).map(item => item.finding),
    ];
    for (const entry of entries) {
      const text = clean(entry);
      if (text) lines.add(text);
    }
  }
  if (!commit?.subject && !lines.size && !files.length) return null;
  const source = "Entire checkpoint " + id + (commit ? " (commit " + commit.sha + ")" : "");
  const title = (commit?.subject || lines.values().next().value || source).slice(0, 160);
  const body = ([...lines].join("\n") || commit?.subject || "Changed files: " + files.join(", ")).slice(0, 8_000);
  const timestamp = commit?.date ?? cp.sessions.find(s => s.created_at)?.created_at;
  const createdAt = timestamp && Number.isFinite(Date.parse(timestamp)) ? new Date(timestamp).toISOString() : now;

  return {
    id: fingerprintId("mem", JSON.stringify(["entire", project, id])),
    project, title, content: body + "\n\n" + source, files, createdAt, updatedAt: createdAt,
    type: "fact", concepts: ["entire"], strength: 7, version: 1, isLatest: true, sessionIds: [],
    origin: { channel: "import", detail: source, capturedAt: now },
  };
}

const unconfirmedImport = "Import not confirmed. Some checkpoints may already be saved. " +
  "Check Memories before retrying the same checkpoint IDs and project.";

async function checkReceiver(base: string, secret: string | undefined, request: typeof fetch) {
  if (!secret) throw new Error("No local AgentMemory credential. Check the selected server and its credentials.");
  const headers = { Authorization: "Bearer " + secret };
  const signal = AbortSignal.timeout(5000);
  let live: Response | undefined;
  try {
    live = await request(base + "/agentmemory/livez", { redirect: "error", signal });
    const worker = live.ok && await live.json();
    if (worker?.service === "agentmemory" && worker.status === "ok") {
      const config = await request(base + "/agentmemory/config/flags", { headers, redirect: "error", signal });
      const body = config.ok && await config.json();
      const mode = embeddingStatusLabel(body?.embeddingProvider);
      if (Array.isArray(body?.flags) && !body.error && mode !== undefined) {
        return { headers, expectedEmbeddingProvider: mode ?? "none", supportsCheck: body.supportsImportEmbeddingCheck === true };
      }
    }
  } catch {
    // A failed probe never sent checkpoint text. Keep server diagnostics out of CLI output.
  }
  if (live?.status === 401 || live?.status === 403) {
    throw new Error("Liveness check denied. Use the direct AgentMemory REST port (Docker default 3111). No checkpoints sent.");
  }
  throw new Error("Could not verify the local AgentMemory server and embedding mode. Check status and credentials. No checkpoints sent.");
}

async function save(
  base: string, secret: string | undefined, memories: Memory[], exportedAt: string, request: typeof fetch,
  requireOnDevice: boolean,
) {
  const { headers, expectedEmbeddingProvider, supportsCheck } = await checkReceiver(base, secret, request);
  if (requireOnDevice && !supportsCheck) {
    throw new Error("Start the server from the same build to enforce --require-on-device. No checkpoints sent.");
  }
  if (requireOnDevice && !/^(none|local \(\d+ dims\))$/.test(expectedEmbeddingProvider)) {
    throw new Error("--require-on-device needs keyword search or local embeddings. No checkpoints sent.");
  }
  let response: Response;
  try {
    response = await request(base + "/agentmemory/import", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        strategy: "skip", expectedEmbeddingProvider,
        exportData: { version: VERSION, exportedAt, sessions: [], observations: {}, summaries: [], memories },
      }),
    });
  } catch {
    throw new Error(unconfirmedImport);
  }
  if (!response.ok) {
    const uncertain = response.status >= 500 || response.status === 408;
    throw new Error("AgentMemory HTTP " + response.status + "." + (uncertain ? " " + unconfirmedImport : ""));
  }
  const result = await response.json().catch(() => null);
  if (result?.success === false && result.error === "embedding_provider_changed") {
    throw new Error("The embedding provider changed. No checkpoints saved. Check agentmemory status before retrying.");
  }
  if (result?.success !== true || !Number.isInteger(result.memories) || !Number.isInteger(result.skipped)
    || result.memories < 0 || result.skipped < 0 || result.memories + result.skipped !== memories.length) {
    throw new Error(unconfirmedImport);
  }
  return { imported: result.memories, skipped: result.skipped };
}

export async function runEntireImport({
  base, secret, args, shellEnv = process.env, run: customRun, request = fetch, log = console.log, error = console.error,
}: {
  base: string; secret?: string; args: string[]; shellEnv?: NodeJS.ProcessEnv; run?: Command; request?: typeof fetch;
  log?: (line: string) => void; error?: (line: string) => void;
}): Promise<number> {
  try {
    const { values } = parseArgs({ args, options: {
      checkpoint: { type: "string" }, limit: { type: "string" }, project: { type: "string" },
      "dry-run": { type: "boolean" }, "require-on-device": { type: "boolean" }, json: { type: "boolean" },
      port: { type: "string", multiple: true }, instance: { type: "string", multiple: true },
    } });
    const dryRun = !!values["dry-run"];
    if (!dryRun && (!isLoopbackUrl(base) || !secretTransportAllowed(base))) {
      throw new Error("Entire import only supports a local AgentMemory server.");
    }
    if ((values.port?.length ?? 0) > 1 || (values.instance?.length ?? 0) > 1) {
      throw new Error("Specify --port and --instance at most once each.");
    }
    const port = values.port?.[0];
    if (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) {
      throw new Error("Use a valid --port (1 to 65535).");
    }
    const id = values.checkpoint;
    if (id !== undefined && (values.limit !== undefined || !checkpointId.safeParse(id).success)) {
      throw new Error("Use a full --checkpoint ID without --limit.");
    }
    const limit = values.limit ?? "10";
    if (!/^[1-9]\d?$/.test(limit) || Number(limit) > 50) throw new Error("--limit must be between 1 and 50.");
    const env = checkpointCommandEnv(shellEnv);
    const run: Command = customRun ?? ((file, args) => command(file, args, env));
    const project = (values.project ?? resolveProject(undefined, env)).trim();
    if (!project || clean(project) !== project) throw new Error("Specify a valid --project name.");

    const ids = id ? [id] : (await explain(run, ["--json", "--limit", limit], listSchema))
      .slice(0, Number(limit)).map(row => row.checkpoint_id);
    const now = new Date().toISOString();
    const memories: Memory[] = [];
    const unique = new Set(ids);
    const commits = await checkpointCommits(run, unique);
    for (const checkpoint of unique) {
      const memory = await readMemory(run, checkpoint, project, now, commits.get(checkpoint));
      if (memory) memories.push(memory);
    }

    const { imported, skipped } = dryRun || !memories.length ? { imported: 0, skipped: 0 }
      : await save(base, secret, memories, now, request, !!values["require-on-device"]);
    const omitted = ids.length - memories.length;
    if (values.json) {
      log(JSON.stringify({ project, dryRun, imported, skipped, omitted, ...(dryRun ? { memories } : {}) }));
    } else {
      if (dryRun) {
        for (const memory of memories) log(memory.title + "\n" + memory.content + "\n");
      }
      const summary = dryRun ? memories.length + " candidates, nothing written" : imported + " saved, " + skipped + " already present";
      log(project + ": " + summary + (omitted ? ", " + omitted + " empty or duplicate" : "") + ".");
    }
    return 0;
  } catch (err) {
    error(err instanceof Error ? err.message : "Entire import failed.");
    return 1;
  }
}
