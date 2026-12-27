import { stat } from "node:fs/promises";
import { getEnvVar } from "../config.js";
import { stateScopeFilePath } from "../functions/audit.js";
import { getGraphGeneration } from "./graph-generation.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";

// The state worker saves one scope as one value, which cannot pass 1 GiB.
export const STATE_SCOPE_SAVE_LIMIT_BYTES = 2 ** 30;

// Scopes that hold every record of a kind and grow with use. The rest are split
// by session, month or shard.
const WHOLE_SCOPES = [
  KV.sessions, KV.summaries, KV.memories, KV.semantic, KV.procedural, KV.lessons,
  KV.crystals, KV.insights, KV.accessLog, KV.actions,
];
const GRAPH_SCOPES = [KV.graphNodes, KV.graphEdges, KV.graphEdgeHistory, KV.graphEdgeKey, KV.graphNameIndex];

export interface ScopeSize {
  scope: string;
  bytes: number;
}

/** Scopes past half of the size that the file-backed state worker can save. */
export async function scopesNearSaveLimit(kv: StateKV): Promise<ScopeSize[]> {
  const dataDir = getEnvVar("AGENTMEMORY_DATA_DIR");
  if (!dataDir || kv.backend === "redis") return [];
  const generation = await getGraphGeneration(kv).catch(() => null);
  const physical = (scope: string) => generation === null ? scope : `${scope}:generation:${generation}`;
  const files = [
    ...WHOLE_SCOPES.map((scope) => ({ scope, file: scope })),
    ...GRAPH_SCOPES.map((scope) => ({ scope, file: physical(scope) })),
  ];
  const sizes = await Promise.all(files.map(async ({ scope, file }) => ({
    scope,
    bytes: await stat(stateScopeFilePath(dataDir, file)).then((info) => info.size, () => 0),
  })));
  return sizes
    .filter(({ bytes }) => bytes >= STATE_SCOPE_SAVE_LIMIT_BYTES / 2)
    .sort((a, b) => b.bytes - a.bytes);
}
