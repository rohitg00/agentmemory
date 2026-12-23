import type { StateKV } from "./kv.js";
import { withKeyedLock } from "./keyed-mutex.js";
import { KV } from "./schema.js";

const SEMANTIC_SOURCES = "consolidation:semanticSources";

export type SemanticSources = Record<string, string>;

export const withSemanticProgressLock = <T>(work: () => Promise<T>): Promise<T> =>
  withKeyedLock(SEMANTIC_SOURCES, work);

export const readSemanticSources = (kv: StateKV) =>
  kv.get<SemanticSources>(KV.config, SEMANTIC_SOURCES);

export const writeSemanticSources = (kv: StateKV, sources: SemanticSources) =>
  kv.set(KV.config, SEMANTIC_SOURCES, sources);

export const deleteSemanticSources = (kv: StateKV) =>
  kv.delete(KV.config, SEMANTIC_SOURCES);

export const forgetSemanticSources = (kv: StateKV) =>
  withSemanticProgressLock(() => deleteSemanticSources(kv));
