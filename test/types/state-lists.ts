import type { StateKV } from "../../src/state/kv.js";
import { KV } from "../../src/state/schema.js";

const large = [
  KV.insights, KV.semantic, KV.procedural, KV.graphNodes, KV.graphEdges,
  KV.graphEdgeHistory, KV.memories, KV.audit, KV.relations, KV.recentSearches, KV.auditMonth("2026-01"),
] as const;
declare function assertNever<T extends never>(): void;
assertNever<Extract<(typeof large)[number], Parameters<StateKV["list"]>[0]>>();

declare const state: StateKV;
declare const fromHelper: string;
// @ts-expect-error A wrapper must preserve the allowed scope type or use paging.
state.list(fromHelper);
// @ts-expect-error The wire name of a large collection is not a single-frame scope.
state.list("mem:memories");
declare const local: boolean;
const { graphNodes: alias } = KV;
state.list(KV.slots);
state.list<string>(KV.auditMonths);
state.iterate(alias);
state.listPage(KV.auditMonth("2026-01"), { limit: 10 });

// @ts-expect-error A whole graph can exceed the transport frame even through an alias.
state["list"]<Record<string, unknown>>(alias);
// @ts-expect-error A computed scope can also require paging.
state.list(KV.auditMonth("2026-01"));
// @ts-expect-error Both branches of a conditional must be safe to list in one call.
state.list(local ? KV.slots : KV.memories);
