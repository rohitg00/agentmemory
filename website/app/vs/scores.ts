import runs from "@/public/comparison-runs.json";

export const peers = ["mem0", "supermemory", "hindsight", "langgraph"] as const;
export type Peer = typeof peers[number];
export const hasLocalRun = (slug: string): slug is Peer => peers.some((key) => key === slug);

export const labels = {
  hybrid: "AgentMemory", lexical: "AgentMemory", mem0: "Mem0", supermemory: "Supermemory",
  hindsight: "Hindsight", langgraph: "LangGraph", sqlite: "SQLite FTS5",
};
export const groups: Record<string, string> = {
  all: "All questions", "single-hop": "Single-hop", "multi-hop": "Multi-hop", temporal: "Temporal",
  "open-domain": "Open-domain", bridge: "Bridge", comparison: "Comparison",
};
export const limits = { short: "400 tokens", long: "1,200 tokens", five: "First 5 results" };

export type Settings = {
  dataset: keyof typeof runs.datasets;
  group: string;
  limit: keyof typeof limits;
  rank: "hybrid" | "lexical";
  order: "original" | "reranked";
  peer: Peer;
};

export const featured = {
  locomo: { dataset: "locomo", group: "all", limit: "long", rank: "hybrid", order: "original", peer: "mem0" },
  hotpot: { dataset: "hotpot", group: "all", limit: "long", rank: "lexical", order: "reranked", peer: "mem0" },
} satisfies Record<Settings["dataset"], Settings>;

export function hashFor({ dataset, group, limit, rank, order, peer }: Settings) {
  return [dataset, group, limit, rank, order, peer].join("/");
}

export const percent = (n: number, total: number) => (n / total * 100).toFixed(2) + "%";

export function readSettings(hash: string): Settings | undefined {
  const [dataset, id, limit, rank, order, peer] = hash.slice(1).split("/");
  if (dataset !== "locomo" && dataset !== "hotpot") return;
  if (!id && !limit && !rank && !order && !peer) return featured[dataset];
  return {
    dataset,
    group: runs.datasets[dataset].views.find((group) => group.id === id)?.id ?? "all",
    limit: limit === "long" || limit === "five" ? limit : "short",
    rank: rank === "lexical" ? rank : "hybrid",
    order: order === "reranked" ? order : "original",
    peer: hasLocalRun(peer) ? peer : "mem0",
  };
}

export function result(settings: Settings, pair?: Peer) {
  const { dataset, group, rank, order, limit } = settings;
  const data = runs.datasets[dataset];
  const view = data.views.find((v) => v.id === group) ?? data.views[0];
  const scores = view[order][limit];
  const other = pair ?? settings.peer;
  const both = scores[other][rank];
  const ours = scores[rank].hits;
  const theirs = scores[other].hits;
  const tools: (Settings["rank"] | Peer)[] = pair ? [rank, pair] : [rank, ...peers];
  return {
    data, n: view.n, rank, scores, other,
    ranked: tools.sort((a, b) => scores[b].hits - scores[a].hits),
    exclusive: ours + theirs - 2 * both,
    net: ours - theirs,
    overlap: [
      { name: "Both", count: both },
      { name: "AgentMemory only", count: ours - both },
      { name: labels[other] + " only", count: theirs - both },
      { name: "Neither", count: view.n - ours - theirs + both },
    ],
  };
}
