import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { z } from "zod";
import { fingerprintId } from "../state/schema.js";
import type { Memory } from "../types.js";
import { clean, importCommandEnv, importOptions, importProject, saveMemories, validateTarget } from "./import-common.js";

export { importCommandEnv as checkpointCommandEnv };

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

export async function runEntireImport({
  base, secret, args, shellEnv = process.env, run: customRun, request = fetch, log = console.log, error = console.error,
}: {
  base: string; secret?: string; args: string[]; shellEnv?: NodeJS.ProcessEnv; run?: Command; request?: typeof fetch;
  log?: (line: string) => void; error?: (line: string) => void;
}): Promise<number> {
  try {
    const { values } = parseArgs({ args, options: {
      ...importOptions, checkpoint: { type: "string" },
    } });
    const dryRun = !!values["dry-run"];
    validateTarget(base, dryRun, values.port, values.instance, values["data-dir"]);
    const id = values.checkpoint;
    if (id !== undefined && (values.limit !== undefined || !checkpointId.safeParse(id).success)) {
      throw new Error("Use a full --checkpoint ID without --limit.");
    }
    const limit = values.limit ?? "10";
    if (!/^[1-9]\d?$/.test(limit) || Number(limit) > 50) throw new Error("--limit must be between 1 and 50.");
    const env = importCommandEnv(shellEnv);
    const run: Command = customRun ?? ((file, args) => command(file, args, env));
    const project = importProject(values.project, env);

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
      : await saveMemories(base, secret, memories, now, request, !!values["require-on-device"]);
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
