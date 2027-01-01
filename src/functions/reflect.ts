import { createGraphIndexReader } from "../state/graph-retrieval-index.js";
import { lookupObservationSession } from "../state/obs-index.js";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { collectAll, compareInsertionOrder, insertionOrderKey } from "../state/kv.js";
import { KV, fingerprintId } from "../state/schema.js";
import type {
  Insight,
  GraphNode,
  GraphEdge,
  SemanticMemory,
  Lesson,
  Crystal,
  MemoryProvider,
  CompressedObservation,
  Memory,
  Session,
  ReflectedCluster,
} from "../types.js";
import { auditQueryDetails, recordAudit } from "./audit.js";
import { REFLECT_SYSTEM, buildReflectPrompt } from "../prompts/reflect.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { OutOfTime, withinDeadline, withLlmDeadline } from "../providers/_fetch.js";
import { checkPayloadFrameSize, payloadByteLength } from "../state/frame-guard.js";
import { answerText, decodeXmlText } from "../prompts/xml.js";

export const INSIGHT_MAX_RESULTS = 500;
export const INSIGHT_MAX_SOURCES = 20;
export const REFLECT_MAX_RECORD_BYTES = 4 * 1024;
export const REFLECT_MAX_TYPE_BYTES = 16 * 1024;
export const REFLECT_MAX_CONCEPTS = 32;
export const REFLECT_MAX_CONCEPT_BYTES = 128;
export const REFLECT_MAX_RESPONSE_BYTES = 64 * 1024;
// With skipUnchanged, reflect looks past maxClusters for clusters that changed,
// and maxClusters bounds the LLM calls instead.
export const REFLECT_MAX_CANDIDATE_CLUSTERS = 50;
// An unchanged cluster is reflected again before the weekly insight decay
// starts, so the insights it supports are still reinforced.
export const REFLECT_RECHECK_MS = 6 * 24 * 60 * 60 * 1000;
// Least time that must be left, beyond the slowest call so far in the run,
// before reflect starts another LLM call under a budget.
export const REFLECT_CALL_MARGIN_MS = 30_000;
// A call started within the budget may run this long past it. It covers the
// 170 s cap on OpenAI-compatible, OpenRouter and MiniMax requests, so their
// answers are never discarded. Callers wait the budget plus this grace.
export const REFLECT_CALL_GRACE_MS = 180_000;

function positiveLimit(value: unknown, fallback: number, maximum: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return null;
  return Math.min(value, maximum);
}

function validConfidence(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1);
}

// Insights written before the caps above can hold thousands of names and IDs.
function boundedInsight(insight: Insight): Insight | null {
  const names = insight.sourceConceptCluster ?? [];
  const tags = insight.tags ?? [];
  const sources = ["sourceMemoryIds", "sourceLessonIds", "sourceCrystalIds"] as const;
  if (names.length <= REFLECT_MAX_CONCEPTS && tags.length <= REFLECT_MAX_CONCEPTS &&
      sources.every((field) => (insight[field] ?? []).length <= INSIGHT_MAX_SOURCES)) return null;
  const bounded = {
    ...insight,
    sourceConceptCluster: names.slice(0, REFLECT_MAX_CONCEPTS),
    tags: tags.slice(0, REFLECT_MAX_CONCEPTS),
  };
  for (const field of sources) bounded[field] = (insight[field] ?? []).slice(-INSIGHT_MAX_SOURCES);
  return bounded;
}

async function visitInsights(kv: StateKV, visit: (insight: Insight) => void | Promise<void>): Promise<void> {
  if (typeof kv.iterate !== "function") {
    for (const insight of await collectAll<Insight>(kv, KV.insights)) await visit(insight);
    return;
  }
  // One page at a time: a large store would not fit in memory at once.
  for await (const page of kv.iterate<Insight>(KV.insights)) {
    for (const insight of page) await visit(insight);
  }
}

function invalidOption(error: string): { success: false; invalid: true; error: string } {
  return { success: false, invalid: true, error };
}

function selectEvidence<T extends { id: string }>(items: T[], record: (item: T) => unknown): T[] {
  const selected: T[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const item of items) {
    if (selected.length >= INSIGHT_MAX_SOURCES) break;
    if (seen.has(item.id)) continue;
    const size = payloadByteLength([item.id, record(item)]);
    if (size > REFLECT_MAX_RECORD_BYTES || bytes + size > REFLECT_MAX_TYPE_BYTES) continue;
    selected.push(item);
    seen.add(item.id);
    bytes += size;
  }
  return selected;
}

interface ConceptCluster {
  concepts: string[];
  facts: Array<{ fact: string; confidence: number }>;
  lessons: Array<{ content: string; confidence: number }>;
  crystalNarratives: string[];
  factIds: string[];
  lessonIds: string[];
  crystalIds: string[];
}

function parseInsight(attributes: string, content: string, cluster: ConceptCluster) {
  const attributePattern = /(?:^|\s)(confidence|title|sources)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  if (attributes.replace(attributePattern, "").trim()) return null;
  const values = new Map<string, string>();
  for (const match of attributes.matchAll(attributePattern)) {
    if (values.has(match[1])) return null;
    values.set(match[1], match[2] ?? match[3]);
  }
  const confidenceText = values.get("confidence")?.trim();
  const confidence = Number(confidenceText);
  let title = values.get("title")?.trim();
  content = content.trim();
  if (!confidenceText || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 || !title || !content || /<\/?insight\b/.test(content)) return null;

  title = decodeXmlText(title);
  content = decodeXmlText(content);
  if (Buffer.byteLength(title, "utf8") > 256 || Buffer.byteLength(content, "utf8") > REFLECT_MAX_RECORD_BYTES) return null;

  const sourceMemoryIds = new Set<string>();
  const sourceLessonIds = new Set<string>();
  const sourceCrystalIds = new Set<string>();
  for (const label of new Set((values.get("sources") ?? "").split(/[\s,]+/).filter(Boolean))) {
    const match = /^([FLC])([1-9]\d*)$/.exec(label);
    if (!match) return null;
    const index = Number(match[2]) - 1;
    const [ids, selected] = match[1] === "F" ? [cluster.factIds, sourceMemoryIds]
      : match[1] === "L" ? [cluster.lessonIds, sourceLessonIds]
      : [cluster.crystalIds, sourceCrystalIds];
    const id = ids[index];
    if (typeof id !== "string" || !id) return null;
    selected.add(id);
  }
  const sourceCount = sourceMemoryIds.size + sourceLessonIds.size + sourceCrystalIds.size;
  if (sourceCount < 2 || sourceCount > INSIGHT_MAX_SOURCES) return null;
  return {
    confidence, title, content,
    sourceMemoryIds: [...sourceMemoryIds],
    sourceLessonIds: [...sourceLessonIds],
    sourceCrystalIds: [...sourceCrystalIds],
  };
}

function clusterKey(project: string | undefined, concepts: string[]): string {
  return fingerprintId("rcl_v1", JSON.stringify([project || null, [...concepts].sort()]));
}

// Confidence is rounded to one decimal, so a reinforced or weakened item
// counts as a change while the slow drift of decay does not.
function clusterEvidence(cluster: ConceptCluster): string {
  const level = (confidence: number) => Math.round(confidence * 10);
  return fingerprintId("rce_v1", JSON.stringify([
    cluster.factIds, cluster.facts.map((f) => [f.fact, level(f.confidence)]),
    cluster.lessonIds, cluster.lessons.map((l) => [l.content, level(l.confidence)]),
    cluster.crystalIds, cluster.crystalNarratives,
  ]));
}

async function evidenceStillCurrent(
  kv: StateKV,
  parsed: NonNullable<ReturnType<typeof parseInsight>>,
  cluster: ConceptCluster,
): Promise<boolean> {
  const checks = [
    ...parsed.sourceMemoryIds.map((id) => ({
      scope: KV.semantic, id, field: "fact",
      text: cluster.facts[cluster.factIds.indexOf(id)].fact,
    })),
    ...parsed.sourceLessonIds.map((id) => ({
      scope: KV.lessons, id, field: "content",
      text: cluster.lessons[cluster.lessonIds.indexOf(id)].content,
    })),
    ...parsed.sourceCrystalIds.map((id) => ({
      scope: KV.crystals, id, field: "narrative",
      text: cluster.crystalNarratives[cluster.crystalIds.indexOf(id)],
    })),
  ];
  return (await Promise.all(checks.map(async ({ scope, id, field, text }) => {
    const current = await kv.get<Record<string, unknown>>(scope, id);
    return !!current && current[field] === text && current.deleted !== true;
  }))).every(Boolean);
}

function reinforceInsight(insight: Insight): void {
  const now = new Date().toISOString();
  insight.reinforcements++;
  insight.confidence = Math.min(
    1.0,
    insight.confidence + 0.1 * (1 - insight.confidence),
  );
  insight.lastReinforcedAt = now;
  insight.updatedAt = now;
}

async function reflectionGraph(state: StateKV, project?: string): Promise<{
  nodes: GraphNode[]; edges: GraphEdge[]; diagnostic: { status: string; truncated: boolean };
}> {
  const controller = new AbortController();
  const empty = (status: string) => ({ nodes: [], edges: [], diagnostic: { status, truncated: true } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async () => {
    const reader = await createGraphIndexReader(state, { signal: controller.signal, maxReads: 256, maxBytes: 512 * 1024 });
    if (!reader) return empty("unavailable");
    const read = reader.read.bind(reader);
    const sources = new Map<string, Promise<boolean>>();
    const backed = async (row: GraphNode | GraphEdge): Promise<boolean> => {
      for (const id of row.sourceObservationIds) {
        if (reader.remainingReads <= 8) return false;
        let source = sources.get(id);
        if (!source) {
          source = (async () => {
            const memory = await read<Memory>(KV.memories, id);
            if (memory) {
              if (memory.isLatest === false) return false;
              if (!project) return true;
              if (memory.project !== undefined) return memory.project === project;
              return (await read<Session>(KV.sessions, memory.sessionIds?.[0] ?? "memory"))?.project === project;
            }
            const sessionId = await lookupObservationSession({ get: read } as StateKV, id);
            if (!sessionId) return false;
            const observation = await read<CompressedObservation>(KV.observations(sessionId), id);
            if (observation?.id !== id || observation.sessionId !== sessionId) return false;
            return !project || (await read<Session>(KV.sessions, sessionId))?.project === project;
          })();
          sources.set(id, source);
        }
        if (await source) return true;
      }
      return false;
    };
    const inventory = await reader.posting("nodes", "", { limit: 64 });
    let truncated = Boolean(inventory.cursor) || reader.status.incompleteRecords > 0;
    const nodes: GraphNode[] = [];
    for (const id of inventory.ids) {
      if (reader.remainingReads <= 32) { truncated = true; break; }
      const node = await reader.getNode(id);
      if (node && node.type === "concept" && !node.stale && await backed(node)) nodes.push(node);
    }
    const selected = new Set(nodes.map((node) => node.id));
    const edges = new Map<string, GraphEdge>();
    for (const node of nodes) {
      if (reader.remainingReads <= 8) { truncated = true; break; }
      const adjacency = await reader.posting("adjacency", node.id, { limit: 16 });
      truncated ||= Boolean(adjacency.cursor);
      for (const id of adjacency.ids) {
        const edge = await reader.getEdge(id);
        if (edge && !edge.stale && edge.isLatest !== false && selected.has(edge.sourceNodeId) && selected.has(edge.targetNodeId) && await backed(edge)) edges.set(id, edge);
      }
    }
    if (!await reader.finish()) return empty("changed");
    return { nodes, edges: [...edges.values()], diagnostic: { status: "ready", truncated: truncated || reader.exhausted } };
  })().catch(() => empty("unavailable"));
  try {
    return await Promise.race([work, new Promise<ReturnType<typeof empty>>((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(empty("timeout")); }, 500);
    })]);
  } finally { clearTimeout(timer); }
}

function buildGraphClusters(
  nodes: GraphNode[],
  edges: GraphEdge[],
  maxClusters: number,
): string[][] {
  const conceptNodes = nodes.filter(
    (n) => n.type === "concept" && !n.stale,
  );
  if (conceptNodes.length === 0) return [];

  const edgeMap = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.stale || edge.isLatest === false) continue;
    if (!edgeMap.has(edge.sourceNodeId))
      edgeMap.set(edge.sourceNodeId, new Set());
    if (!edgeMap.has(edge.targetNodeId))
      edgeMap.set(edge.targetNodeId, new Set());
    edgeMap.get(edge.sourceNodeId)!.add(edge.targetNodeId);
    edgeMap.get(edge.targetNodeId)!.add(edge.sourceNodeId);
  }

  const degree = new Map<string, number>();
  for (const node of conceptNodes) {
    degree.set(node.id, edgeMap.get(node.id)?.size || 0);
  }

  const sorted = [...conceptNodes].sort(
    (a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0),
  );

  const visited = new Set<string>();
  const clusters: string[][] = [];
  const nodeById = new Map(conceptNodes.map((n) => [n.id, n]));

  for (const seed of sorted) {
    if (clusters.length >= maxClusters) break;
    if (visited.has(seed.id)) continue;

    const cluster: string[] = [];
    const queue = [seed.id];
    const seen = new Set<string>();
    let depth = 0;

    while (queue.length > 0 && depth <= 2) {
      const levelCount = queue.length;
      for (let i = 0; i < levelCount; i++) {
        const current = queue.shift()!;
        if (seen.has(current)) continue;
        seen.add(current);

        const node = nodeById.get(current);
        if (node) {
          cluster.push(node.name);
          visited.add(current);
        }

        const neighbors = edgeMap.get(current) || new Set();
        for (const neighbor of neighbors) {
          if (!seen.has(neighbor)) queue.push(neighbor);
        }
      }
      depth++;
    }

    if (cluster.length >= 2) clusters.push(cluster);
  }

  return clusters;
}

const JACCARD_MIN_SIMILARITY = 0.3;
const JACCARD_STEP_WORK = 8192;
const JACCARD_SLICE_MS = 20;

const LESSON_FILLERS = new Set((
  "about after again always avoid before check could doing ensure every from have into just keep " +
  "lesson lessons make must need never only project remember should some sure than that their them " +
  "then these they this those using verify what when where which will with without would your"
).split(" "));

// Temporary tags for project reflection only. Bound both extraction and subsequent evidence scans.
function lessonTopics(lessons: Lesson[]): Lesson[] {
  const topics: Lesson[] = [];
  for (const lesson of lessons.slice(-128)) {
    if (lesson.tags?.length || !lesson.content || lesson.content.length > REFLECT_MAX_RECORD_BYTES) continue;
    const words = lesson.content.slice(0, 512).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const tags = new Set<string>();
    for (const word of words) {
      if (word.length < 4 || word.length > 32 || !/\p{L}/u.test(word) || LESSON_FILLERS.has(word)) continue;
      tags.add(word);
      if (tags.size === 8) break;
    }
    if (tags.size >= 2) topics.push({ ...lesson, tags: [...tags] });
  }
  return topics;
}

function* jaccardClusterSteps(
  semanticMemories: SemanticMemory[],
  lessons: Lesson[],
  maxClusters: number,
  minShared = 1,
): Generator<void, string[][]> {
  let work = 0;
  const spend = (cost = 1) => {
    work += cost;
    if (work < JACCARD_STEP_WORK) return false;
    work = 0;
    return true;
  };
  const termIds = new Map<string, number>();
  const names: string[] = [];
  const docIds = new Map<string, number>();
  const termsInDoc: number[][] = [];
  const index = (docKey: string, term: string) => {
    let doc = docIds.get(docKey);
    if (doc === undefined) docIds.set(docKey, doc = docIds.size);
    let id = termIds.get(term);
    if (id === undefined) {
      termIds.set(term, id = names.length);
      names.push(term);
    }
    (termsInDoc[doc] ??= []).push(id);
  };

  for (const sem of semanticMemories) {
    for (const term of sem.fact.toLowerCase().split(/\s+/)) {
      if (term.length > 3) index(sem.id, term);
      if (spend()) yield;
    }
  }
  for (const lesson of lessons) {
    if (!lesson.tags?.length) {
      if (spend()) yield;
      continue;
    }
    for (const tag of lesson.tags) {
      index(lesson.id, tag.toLowerCase());
      if (spend()) yield;
    }
  }

  const docsOf: number[][] = [];
  const lastDoc = new Int32Array(names.length).fill(-1);
  for (const [doc, terms] of termsInDoc.entries()) {
    for (const term of terms) {
      if (lastDoc[term] !== doc) {
        lastDoc[term] = doc;
        (docsOf[term] ??= []).push(doc);
      }
      if (spend()) yield;
    }
  }

  const concepts: number[] = [];
  for (const [term, docs] of docsOf.entries()) {
    if (docs.length >= 2) concepts.push(term);
    if (spend()) yield;
  }
  const termsOf: number[][] = [];
  for (const term of concepts) {
    for (const doc of docsOf[term]) {
      (termsOf[doc] ??= []).push(term);
      if (spend()) yield;
    }
  }

  const byDocCount: number[][] = [];
  for (const term of concepts) {
    (byDocCount[docsOf[term].length] ??= []).push(term);
    if (spend()) yield;
  }
  const byFrequency: number[] = [];
  for (const terms of byDocCount) {
    for (const term of terms ?? []) byFrequency.push(term);
    if (spend(1 + (terms?.length ?? 0))) yield;
  }
  const firstWithMoreDocs = (size: number) => {
    let low = 0;
    let high = byFrequency.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (docsOf[byFrequency[mid]].length > size) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const intersect = (a: number[], b: number[]) => {
    let count = 0;
    for (let i = 0, j = 0; i < a.length && j < b.length;) {
      if (a[i] < b[j]) i++;
      else if (a[i] > b[j]) j++;
      else { count++; i++; j++; }
    }
    return count;
  };

  const visited = new Uint8Array(termIds.size);
  const shared = new Int32Array(termIds.size);
  const touched: number[] = [];
  const clusters: number[][] = [];

  for (const concept of concepts) {
    if (clusters.length >= maxClusters) break;
    if (spend()) yield;
    if (visited[concept]) continue;
    visited[concept] = 1;

    const docsA = docsOf[concept];
    const minDocs = Math.max(1, Math.floor(docsA.length * JACCARD_MIN_SIMILARITY));
    const maxDocs = Math.ceil(docsA.length / JACCARD_MIN_SIMILARITY);
    const from = firstWithMoreDocs(minDocs);
    const to = firstWithMoreDocs(maxDocs);
    let postingCost = 0;
    for (const doc of docsA) {
      postingCost += termsOf[doc].length;
      if (spend()) yield;
    }

    if ((to - from) * docsA.length < postingCost) {
      for (let i = from; i < to; i++) {
        const other = byFrequency[i];
        if (visited[other]) continue;
        const intersection = intersect(docsA, docsOf[other]);
        if (intersection > 0) {
          shared[other] = intersection;
          touched.push(other);
        }
        if (spend(docsA.length + docsOf[other].length)) yield;
      }
    } else {
      for (const doc of docsA) {
        for (const other of termsOf[doc]) {
          const size = docsOf[other].length;
          if (size > minDocs && size <= maxDocs && !visited[other] && shared[other]++ === 0) touched.push(other);
          if (spend()) yield;
        }
      }
    }

    const joined: number[] = [];
    for (const other of touched) {
      const intersection = shared[other];
      shared[other] = 0;
      const union = docsA.length + docsOf[other].length - intersection;
      if (intersection >= minShared && intersection / union > JACCARD_MIN_SIMILARITY) joined.push(other);
    }
    touched.length = 0;
    joined.sort((a, b) => a - b);
    for (const other of joined) visited[other] = 1;

    if (joined.length > 0) clusters.push([concept, ...joined]);
  }

  return clusters.map((cluster) => cluster.map((term) => names[term]));
}

export function buildJaccardClusters(
  semanticMemories: SemanticMemory[],
  lessons: Lesson[],
  maxClusters: number,
): string[][] {
  const steps = jaccardClusterSteps(semanticMemories, lessons, maxClusters);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export async function buildJaccardClustersYielding(
  semanticMemories: SemanticMemory[],
  lessons: Lesson[],
  maxClusters: number,
  minShared = 1,
): Promise<string[][]> {
  const steps = jaccardClusterSteps(semanticMemories, lessons, maxClusters, minShared);
  let sliceStart = Date.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (Date.now() - sliceStart >= JACCARD_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = Date.now();
    }
  }
}

export function registerReflectFunctions(
  sdk: IIIClient,
  state: StateKV,
  provider: MemoryProvider,
): void {
  const kv = state;
  // Runs of mem::reflect can overlap: the consolidation timer, a session that
  // stops after the cooldown and an eviction sweep each start the pipeline on
  // their own. A cluster another run is reflecting has no record yet, so a
  // run with skipUnchanged leaves it to that run instead of asking again.
  const clustersInFlight = new Map<string, number>();
  const claimCluster = (key: string) => {
    clustersInFlight.set(key, (clustersInFlight.get(key) ?? 0) + 1);
  };
  const releaseCluster = (key: string) => {
    const holders = (clustersInFlight.get(key) ?? 1) - 1;
    if (holders > 0) clustersInFlight.set(key, holders);
    else clustersInFlight.delete(key);
  };
  sdk.registerFunction("mem::reflect", 
    async (data: { maxClusters?: number; project?: string; budgetMs?: number; skipUnchanged?: boolean }) => {
      const startMs = Date.now();
      const maxClusters = positiveLimit(data?.maxClusters, 10, 20);
      if (maxClusters === null) return invalidOption("maxClusters must be a positive safe integer");
      const budgetMs = data?.budgetMs;
      if (budgetMs !== undefined && !(typeof budgetMs === "number" && Number.isSafeInteger(budgetMs) && budgetMs > 0)) {
        return invalidOption("budgetMs must be a positive safe integer");
      }
      const deadline = budgetMs === undefined ? undefined : startMs + budgetMs;
      const skipUnchanged = data?.skipUnchanged === true;
      const clusterLimit = skipUnchanged ? REFLECT_MAX_CANDIDATE_CLUSTERS : maxClusters;
      const kv = state;
      const maxInsightsPerCluster = 5;
      const maxTotal = 50;

      const [graph, semanticMemories, lessons, crystals] =
        await Promise.all([
          reflectionGraph(kv, data?.project),
          collectAll<SemanticMemory>(kv, KV.semantic).catch(() => []),
          collectAll<Lesson>(kv, KV.lessons).catch(() => []),
          collectAll<Crystal>(kv, KV.crystals).catch(() => []),
        ]);

      let activeLessons = lessons.filter((l) => !l.deleted);
      let scopedCrystals = crystals;
      if (data?.project) {
        activeLessons = activeLessons.filter((l) => l.project === data.project);
        scopedCrystals = crystals.filter((c) => c.project === data.project);
      }

      let conceptClusters = buildGraphClusters(
        graph.nodes,
        graph.edges,
        clusterLimit,
      );

      const clusterStrategy = conceptClusters.length === 0 ? "jaccard" : "graph";
      const usedFallback = clusterStrategy === "jaccard";
      if (usedFallback) {
        conceptClusters = await buildJaccardClustersYielding(
          semanticMemories,
          activeLessons,
          clusterLimit,
        );
      }
      const textOnly = !!data?.project && !conceptClusters.length && activeLessons.length >= 3;
      if (textOnly) {
        activeLessons = lessonTopics(activeLessons);
        conceptClusters = await buildJaccardClustersYielding([], activeLessons, clusterLimit, 3);
      }

      let newInsights = 0;
      let reinforced = 0;
      let clustersSkipped = 0;
      let clustersProcessed = 0;
      let clustersBusy = 0;
      let clustersUnchanged = 0;
      let clustersDeferred = 0;
      let outOfTime = false;
      let slowestCallMs = 0;
      let totalInsights = 0;
      let rejectedInsights = 0;
      let failedClusters = 0;
      const acceptedIds = new Set<string>();

      for (const [index, candidates] of conceptClusters.entries()) {
        if (totalInsights >= maxTotal) break;
        if (clustersProcessed >= maxClusters) {
          clustersDeferred = conceptClusters.length - index;
          break;
        }
        const conceptNames = [...new Set(candidates)]
          .filter((name) => payloadByteLength(name) <= REFLECT_MAX_CONCEPT_BYTES)
          .slice(0, REFLECT_MAX_CONCEPTS);

        const conceptSet = new Set(conceptNames.map((c) => c.toLowerCase()));

        const clusterFacts = textOnly ? [] : selectEvidence(semanticMemories.filter((s) => {
          const factTerms = s.fact.toLowerCase().split(/\s+/);
          return factTerms.some((t) => conceptSet.has(t));
        }), (f) => ({ source: `F${INSIGHT_MAX_SOURCES}`, fact: f.fact, confidence: f.confidence }));

        const clusterLessons = selectEvidence(activeLessons.filter((l) => {
          if (textOnly) {
            const [anchor] = conceptNames;
            return l.tags.includes(anchor) && l.tags.some((t) => t !== anchor && conceptSet.has(t));
          }
          return l.tags?.some((t) => conceptSet.has(t.toLowerCase())) ||
            conceptNames.some((c) => l.content.toLowerCase().includes(c.toLowerCase()));
        }), (l) => ({ source: `L${INSIGHT_MAX_SOURCES}`, content: l.content, confidence: l.confidence }));

        // Imported or older crystals can hold lessons that are not strings.
        const clusterCrystals = textOnly ? [] : selectEvidence(scopedCrystals.filter((c) =>
          Array.isArray(c.lessons) && c.lessons.some((l) =>
            typeof l === "string" &&
            conceptNames.some((cn) =>
              l.toLowerCase().includes(cn.toLowerCase()),
            ),
          ),
        ), (c) => ({ source: `C${INSIGHT_MAX_SOURCES}`, narrative: c.narrative }));

        const totalItems =
          clusterFacts.length + clusterLessons.length + clusterCrystals.length;
        if (totalItems < 3) {
          clustersSkipped++;
          continue;
        }

        const cluster: ConceptCluster = {
          concepts: conceptNames,
          facts: clusterFacts.map((f) => ({
            fact: f.fact,
            confidence: f.confidence,
          })),
          lessons: clusterLessons.map((l) => ({
            content: l.content,
            confidence: l.confidence,
          })),
          crystalNarratives: clusterCrystals.map((c) => c.narrative),
          factIds: clusterFacts.map((f) => f.id),
          lessonIds: clusterLessons.map((l) => l.id),
          crystalIds: clusterCrystals.map((c) => c.id),
        };

        const key = clusterKey(data?.project, conceptNames);
        const evidence = clusterEvidence(cluster);
        // Checked and claimed with no await in between, so two runs cannot
        // both find the cluster free. Only a run under a budget claims: its
        // call is abandoned once the budget and grace pass, so a provider
        // that never answers cannot hold a cluster for good.
        if (skipUnchanged && clustersInFlight.has(key)) {
          clustersBusy++;
          continue;
        }
        const claimed = deadline !== undefined;
        if (claimed) claimCluster(key);
        if (skipUnchanged) {
          const last = await kv.get<ReflectedCluster>(KV.reflectClusters, key).catch(() => null);
          if (last?.evidence === evidence && Date.now() - Date.parse(last.reflectedAt) < REFLECT_RECHECK_MS) {
            if (claimed) releaseCluster(key);
            clustersUnchanged++;
            continue;
          }
        }
        if (deadline !== undefined && deadline - Date.now() < slowestCallMs + REFLECT_CALL_MARGIN_MS) {
          if (claimed) releaseCluster(key);
          outOfTime = true;
          clustersDeferred = conceptClusters.length - index;
          break;
        }

        const failedBefore = failedClusters;
        let settled = false;
        let malformed = false;
        let callStart: number | undefined;
        try {
          const prompt = buildReflectPrompt(cluster);
          callStart = Date.now();
          const response = deadline === undefined
            ? await provider.summarize(REFLECT_SYSTEM, prompt)
            : await withinDeadline(
              withLlmDeadline(deadline + REFLECT_CALL_GRACE_MS, () => provider.summarize(REFLECT_SYSTEM, prompt)),
              deadline + REFLECT_CALL_GRACE_MS,
            );
          slowestCallMs = Math.max(slowestCallMs, Date.now() - callStart);
          settled = true;
          clustersProcessed++;
          if (Buffer.byteLength(response, "utf8") > REFLECT_MAX_RESPONSE_BYTES) {
            failedClusters++;
            continue;
          }

          const answer = answerText(response, "insights");
          const matches = [...answer.matchAll(/<insight\b([^<>]*)>([\s\S]*?)<\/insight>/g)];
          const incomplete = (answer.match(/<insight\b/g) ?? []).length - matches.length;
          if (incomplete > 0) {
            rejectedInsights += incomplete;
            failedClusters++;
          }
          if (matches.length === 0) {
            if (!incomplete && !/<insights>\s*<\/insights>/.test(response)) failedClusters++;
            continue;
          }
          let clusterCount = 0;

          for (const match of matches) {
            if (clusterCount >= maxInsightsPerCluster || totalInsights >= maxTotal) break;
            const parsed = parseInsight(match[1], match[2], cluster);
            if (!parsed) {
              rejectedInsights++;
              malformed = true;
              continue;
            }
            const { confidence, title, content } = parsed;

            const fp = fingerprintId("ins_v1", JSON.stringify([1, data?.project || null, content.toLowerCase()]));
            if (acceptedIds.has(fp)) {
              rejectedInsights++;
              continue;
            }
            const accepted = await withKeyedLock(`insight:${fp}`, async () => {
              if (!await evidenceStillCurrent(kv, parsed, cluster)) return false;
              const existing = await kv.get<Insight>(KV.insights, fp);
              const evidence = {
                sourceMemoryIds: parsed.sourceMemoryIds,
                sourceLessonIds: parsed.sourceLessonIds,
                sourceCrystalIds: parsed.sourceCrystalIds,
                evidenceVersion: 1 as const,
              };
              if (existing && !existing.deleted) {
                const insight = {
                  ...existing, ...evidence, title,
                  sourceConceptCluster: conceptNames, tags: conceptNames,
                };
                reinforceInsight(insight);
                await kv.set(KV.insights, insight.id, insight);
                reinforced++;
              } else {
                const now = new Date().toISOString();
                const insight: Insight = {
                  id: fp, title, content, confidence,
                  reinforcements: 0,
                  sourceConceptCluster: conceptNames,
                  ...evidence,
                  project: data?.project,
                  tags: conceptNames,
                  createdAt: now, updatedAt: now,
                  decayRate: 0.05,
                };
                await kv.set(KV.insights, insight.id, insight);
                newInsights++;
              }
              return true;
            });
            if (!accepted) {
              rejectedInsights++;
              continue;
            }
            acceptedIds.add(fp);

            clusterCount++;
            totalInsights++;
          }
        } catch (err) {
          if (callStart !== undefined && !settled) {
            slowestCallMs = Math.max(slowestCallMs, Date.now() - callStart);
          }
          if (err instanceof OutOfTime) {
            outOfTime = true;
            clustersDeferred = conceptClusters.length - index;
            break;
          }
          if (!settled) clustersProcessed++;
          failedClusters++;
          continue;
        } finally {
          // Only a cluster the model answered cleanly is remembered, so a
          // failed, malformed or abandoned one is tried again on the next run.
          if (skipUnchanged && settled && !malformed && failedClusters === failedBefore) {
            const record: ReflectedCluster = {
              id: key, project: data?.project || null, concepts: conceptNames,
              evidence, reflectedAt: new Date(Date.now()).toISOString(),
            };
            await kv.set(KV.reflectClusters, key, record).catch(() => {});
          }
          // Released only once the record is written, so a run that finds the
          // cluster free also finds its record.
          if (claimed) releaseCluster(key);
        }
      }

      try {
        await recordAudit(kv, "reflect", "mem::reflect", [], {
          newInsights,
          reinforced,
          clustersProcessed,
          clustersSkipped,
          clustersUnchanged,
          clustersBusy,
          clustersDeferred,
          outOfTime,
          clusterStrategy,
          usedFallback,
          rejectedInsights,
          failedClusters,
        });
      } catch {}

      return {
        success: failedClusters === 0,
        newInsights,
        reinforced,
        clustersProcessed,
        clustersSkipped,
        clustersUnchanged,
        clustersBusy,
        clustersDeferred,
        outOfTime,
        clusterStrategy,
        /** @deprecated Use clusterStrategy to identify the clustering algorithm. */
        usedFallback,
        rejectedInsights,
        failedClusters,
        graph: { ...graph.diagnostic, nodes: graph.nodes.length, edges: graph.edges.length },
      };
    },
  );

  sdk.registerFunction("mem::insight-list", 
    async (data: {
      project?: string;
      minConfidence?: number;
      limit?: number;
    }) => {
      const limit = positiveLimit(data?.limit, 50, INSIGHT_MAX_RESULTS);
      if (limit === null) return invalidOption("limit must be a positive safe integer");
      if (!validConfidence(data?.minConfidence)) return invalidOption("minConfidence must be a finite number between 0 and 1");
      const minConfidence = data?.minConfidence ?? 0;
      const redisOrder = typeof kv.iterate === "function" && kv.backend === "redis";
      type Entry = { insight: Insight; order: ReturnType<typeof insertionOrderKey> };
      const items: Entry[] = [];
      const compare = (a: Entry, b: Entry) =>
        b.insight.confidence - a.insight.confidence ||
        (redisOrder ? compareInsertionOrder(a.order, b.order) : 0);
      const consider = (insight: Insight) => {
        if (insight.deleted || !(insight.confidence >= minConfidence)) return;
        if (data?.project && insight.project !== data.project) return;
        const entry: Entry = {
          insight,
          order: redisOrder ? insertionOrderKey(insight) : { at: 0, id: "" },
        };
        if (items.length === limit && compare(entry, items[items.length - 1]!) >= 0) return;
        let low = 0;
        let high = items.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (compare(entry, items[middle]!) < 0) high = middle;
          else low = middle + 1;
        }
        items.splice(low, 0, entry);
        if (items.length > limit) items.pop();
      };
      await visitInsights(kv, consider);

      const result = { success: true, insights: items.map((entry) => entry.insight) };
      return checkPayloadFrameSize(result, "reduce limit or filter by project") ?? result;
    },
  );

  sdk.registerFunction("mem::insight-search", 
    async (data: {
      query: string;
      project?: string;
      minConfidence?: number;
      limit?: number;
    }) => {
      if (typeof data?.query !== "string" || !data.query.trim()) {
        return invalidOption("query is required");
      }
      const limit = positiveLimit(data.limit, 10, INSIGHT_MAX_RESULTS);
      if (limit === null) return invalidOption("limit must be a positive safe integer");
      if (!validConfidence(data.minConfidence)) return invalidOption("minConfidence must be a finite number between 0 and 1");
      const query = data.query.toLowerCase();
      const minConfidence = data.minConfidence ?? 0.1;

      const terms = query.split(/\s+/).filter((t) => t.length > 1);
      const scored: Array<{ insight: Insight; score: number }> = [];
      await visitInsights(kv, (insight) => {
        if (insight.deleted || !(insight.confidence >= minConfidence)) return;
        if (data.project && insight.project !== data.project) return;
        const text = `${insight.title} ${insight.content} ${(insight.tags ?? []).join(" ")}`.toLowerCase();
        const matchCount = terms.filter((t) => text.includes(t)).length;
        if (matchCount === 0) return;
        const since = new Date(insight.lastReinforcedAt || insight.createdAt).getTime();
        const daysSince = (Date.now() - since) / (1000 * 60 * 60 * 24);
        const recencyBoost = 1 / (1 + daysSince * 0.01);
        scored.push({ insight, score: insight.confidence * (matchCount / terms.length) * recencyBoost });
      });

      scored.sort((a, b) => b.score - a.score);

      try {
        await recordAudit(kv, "insight_search", "mem::insight-search", [], {
          ...auditQueryDetails(data.query),
          resultCount: scored.length,
        });
      } catch {}

      const result = {
        success: true,
        insights: scored.slice(0, limit).map((s) => ({
          ...s.insight,
          score: Math.round(s.score * 1000) / 1000,
        })),
      };
      return checkPayloadFrameSize(result, "reduce limit or narrow the search") ?? result;
    },
  );

  sdk.registerFunction("mem::insight-decay-sweep", 
    async () => {
      let total = 0;
      let trimmed = 0;
      let decayed = 0;
      let softDeleted = 0;
      const now = Date.now();
      const timestamp = new Date().toISOString();
      const dirty: string[] = [];

      const weeksDue = (insight: Insight) => {
        if (insight.deleted) return 0;
        const baseline = Math.max(...[
          insight.createdAt, insight.lastDecayedAt, insight.lastReinforcedAt,
        ].filter((date): date is string => !!date).map((date) => new Date(date).getTime()));
        const weeks = (now - baseline) / (1000 * 60 * 60 * 24 * 7);
        return Number.isFinite(weeks) && weeks >= 1 ? weeks : 0;
      };

      await visitInsights(kv, async (item) => {
        total++;
        if (!weeksDue(item) && !boundedInsight(item)) return;
        await withKeyedLock(`insight:${item.id}`, async () => {
          const current = await kv.get<Insight>(KV.insights, item.id);
          if (!current) return;
          const bounded = boundedInsight(current);
          const insight = bounded ?? { ...current };
          const weeks = weeksDue(current);
          const newConfidence = Math.max(0.05, insight.confidence - insight.decayRate * weeks);
          const decays = weeks > 0 && newConfidence !== insight.confidence;
          if (!bounded && !decays) return;
          if (decays) {
            insight.confidence = Math.round(newConfidence * 1000) / 1000;
            insight.lastDecayedAt = timestamp;
            insight.updatedAt = timestamp;
            if (insight.confidence <= 0.1 && insight.reinforcements === 0) insight.deleted = true;
          }
          await kv.set(KV.insights, insight.id, insight);
          if (bounded) trimmed++;
          if (!decays) return;
          if (insight.deleted) softDeleted++;
          else decayed++;
          dirty.push(insight.id);
        });
      });

      await recordAudit(kv, "reflect", "mem::insight-decay-sweep", dirty, {
        event: "insight.decay",
        decayed,
        softDeleted,
        trimmed,
        total,
        timestamp,
      });

      return { success: true, decayed, softDeleted, trimmed, total };
    },
  );
}
