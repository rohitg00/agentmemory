import type { SemanticProgress } from "../types.js";
import type { StateKV } from "./kv.js";
import { withKeyedLock } from "./keyed-mutex.js";
import { KV } from "./schema.js";

const PROGRESS_KEY = "state";

let replacing = 0;
let generation = 0;

export const withSemanticRunLock = <T>(work: () => Promise<T>): Promise<T> =>
  withKeyedLock("semantic:run", work);

// Held only around store writes, never across a model call, so a replace never waits on one.
export const withSemanticCommitLock = <T>(work: () => Promise<T>): Promise<T> =>
  withKeyedLock("semantic:commit", work);

export function watchSemanticStore(): () => boolean {
  const seen = generation;
  const busy = replacing > 0;
  return () => !busy && replacing === 0 && generation === seen;
}

export async function beginSemanticReplace(): Promise<() => void> {
  await withSemanticCommitLock(async () => {
    replacing++;
    generation++;
  });
  return () => {
    replacing--;
    generation++;
  };
}

export const readSemanticProgress = (kv: StateKV) =>
  kv.get<SemanticProgress>(KV.semanticProgress, PROGRESS_KEY);

export const writeSemanticProgress = (kv: StateKV, progress: SemanticProgress) =>
  kv.set(KV.semanticProgress, PROGRESS_KEY, progress);

// Empty marks mean that nothing is read yet. No record at all means a store that never
// ran, which starts at the newest summaries.
export const resetSemanticProgress = (kv: StateKV) =>
  writeSemanticProgress(kv, { marks: {}, retryTurn: false });
