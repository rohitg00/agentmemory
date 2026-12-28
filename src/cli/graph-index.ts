interface GraphIndexCommandOptions {
  base: string;
  args: string[];
  secret?: string;
  usesClientEnv?: boolean;
  log?: (line: string) => void;
}

const VALUE_FLAGS = new Set(["--port", "--instance", "--data-dir", "--tools"]);

export async function runGraphIndexCommand(options: GraphIndexCommandOptions): Promise<number> {
  const log = options.log ?? console.log;
  const json = options.args.includes("--json");
  const endpoint = new Map<string, string>();
  let invalidSelector: string | undefined;
  let hasDataDir = false;
  const output = (value: Record<string, unknown>): void => {
    if (json) { log(JSON.stringify(value, null, 2)); return; }
    if (value.error) { log(String(value.error)); return; }
    if (Array.isArray(value.records)) {
      log(`Scanned ${value.scanned} records. Found ${value.records.length} here, ${value.incompleteRecords} incomplete in the index.`);
      for (const record of value.records) log(JSON.stringify(record));
      if (typeof value.nextCursor === "string" && /^[\w.:@-]{1,320}$/.test(value.nextCursor)) {
        if (hasDataDir || options.usesClientEnv) {
          const directory = hasDataDir ? " with the same --data-dir" : "";
          log(`For the next page, rerun the original command${directory} in the same environment. Add or replace --cursor ${value.nextCursor}`);
          return;
        }
        const next = ["agentmemory", "graph-index", "incomplete"];
        for (const [flag, value] of endpoint) next.push(flag, value);
        if (page.has("limit")) next.push("--limit", page.get("limit")!);
        next.push("--cursor", value.nextCursor);
        log("Next page: " + next.join(" "));
      }
      return;
    }
    log(`Graph index: ${value.state ?? "unknown"}`);
    if (value.jobId) log(`Job: ${value.jobId}, processed ${value.processed ?? 0} of ${value.total ?? "unknown"}`);
    if (value.action) log(String(value.action));
  };
  let command: string | undefined;
  let allowLegacyScan = false;
  const page = new URLSearchParams();
  try {
    for (let i = 0; i < options.args.length; i++) {
      const arg = options.args[i]!;
      if (arg === "--json") continue;
      if (arg === "--allow-legacy-scan") { allowLegacyScan = true; continue; }
      if (arg === "--limit" || arg === "--cursor") {
        const value = options.args[++i];
        const key = arg.slice(2);
        if (!value || value.startsWith("--") || page.has(key)) throw new Error(`Supply one value for ${arg}`);
        if (key === "limit" && !/^(?:[1-9]\d?|100)$/.test(value)) throw new Error("Use a limit from 1 to 100");
        if (key === "cursor" && value.length > 320) throw new Error("Invalid cursor");
        page.set(key, value);
        continue;
      }
      const flag = arg.split("=", 1)[0]!;
      if (VALUE_FLAGS.has(flag)) {
        const value = arg === flag ? options.args[++i] : arg.slice(flag.length + 1);
        if (!value || value.startsWith("--")) throw new Error("Missing value for " + flag);
        if (flag === "--data-dir") hasDataDir = true;
        if (flag === "--port" || flag === "--instance") {
          if (!/^\d+$/.test(value) || endpoint.has(flag)) invalidSelector = flag;
          else endpoint.set(flag, value);
        }
        continue;
      }
      if (arg === "--verbose" || arg === "-v") continue;
      if (!command && ["status", "incomplete", "migrate", "resume"].includes(arg)) { command = arg; continue; }
      throw new Error(`Unknown graph-index argument: ${arg}`);
    }
    command ??= "status";
    // Only the paged command reconstructs selectors. Maintenance uses the daemon already resolved by the CLI.
    if (command === "incomplete" && invalidSelector) throw new Error("Supply one numeric value for " + invalidSelector);
    if (page.size && command !== "incomplete") throw new Error("Only incomplete accepts --limit and --cursor");
    if ((command === "status" || command === "incomplete") && allowLegacyScan) throw new Error(`${command} does not accept --allow-legacy-scan`);
    if (command === "migrate" && !allowLegacyScan) {
      throw new Error("Migration requires --allow-legacy-scan. Initial discovery reads each complete legacy graph scope and can use substantial memory; run it during maintenance.");
    }
  } catch (error) {
    output({ error: error instanceof Error ? error.message : String(error) });
    return 2;
  }
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.secret) headers.Authorization = `Bearer ${options.secret}`;
    const readOnly = command === "status" || command === "incomplete";
    if (!readOnly) headers["Content-Type"] = "application/json";
    const path = command === "status" ? "" : `/${command}`;
    const query = page.size ? `?${page}` : "";
    const response = await fetch(`${options.base}/agentmemory/graph/index${path}${query}`, {
      redirect: "error",
      method: readOnly ? "GET" : "POST",
      headers,
      ...(readOnly ? {} : { body: JSON.stringify({ allowLegacyScan }) }),
      signal: AbortSignal.timeout(10_000),
    });
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Server returned an invalid graph-index response");
    output({ ...(value as Record<string, unknown>), ...(!response.ok ? { httpStatus: response.status } : {}) });
    return response.ok ? 0 : 1;
  } catch (error) {
    output({ error: error instanceof Error ? error.message : String(error) });
    return 1;
  }
}
