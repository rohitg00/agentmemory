import type { Metadata } from "next";
import { GuideHeader } from "@/components/site/GuideHeader";
import { COMPETITORS } from "@/lib/compare";
import { questions } from "@/lib/retrieval";
import { pageMetadata } from "@/lib/seo";
import { Retrieval } from "@/components/site/Retrieval";
import { Coverage } from "./Coverage";
import { PublishedRun } from "./PublishedRun";
import { Directory } from "./Directory";
import { ComparisonPage } from "./ComparisonPage";
import s from "./vs.module.css";

export const metadata: Metadata = pageMetadata({
  path: "/vs",
  title: "Compare AI memory tools on retrieval and setup",
  description: "See which AI memory tools retrieved the most evidence on 1,731 questions. Compare local HotpotQA and LoCoMo results, deployment options and integrations.",
});

const thresholds = [
  [0, 8, 2, 10], [12, 4, 14, 6],
  [3, 11, 1, 9], [15, 7, 13, 5],
];

function Overlap() {
  const dots = ["", ""];
  for (let y = 0; y < 56; y++) {
    for (let x = 0; x < 94; x++) {
      const left = Math.hypot(x - 30, y - 27);
      const right = Math.hypot(x - 63, y - 27);
      const shared = Math.max(left, right) < 26;
      const side = shared ? (x + y) % 2 : Number(right < left);
      const radius = Math.min(left, right);
      if (radius > 26) continue;
      const intensity = 0.85 - 0.48 * (radius / 26) ** 2 + (y - 27) * 0.009;
      const threshold = (thresholds[y % 4][x % 4] + 0.5) / 16;
      if (shared || intensity >= threshold) dots[side] += `M${x} ${y}h1`;
    }
  }
  return (
    <svg viewBox="0 0 94 56" shapeRendering="crispEdges" fill="none" className={s.overlap} aria-hidden="true">
      <path d={dots[0]} stroke="var(--accent)" />
      <path d={dots[1]} stroke="var(--ink)" />
    </svg>
  );
}

export default function Page() {
  return (
    <ComparisonPage>
      <GuideHeader
        eyebrow="Retrieval benchmarks"
        title="Compare memory tools"
        illustration={<Overlap />}
        lede={<>See how often six local systems found the evidence for {questions} questions, or <a href="#features">browse all {COMPETITORS.length} comparisons</a> by features and deployment.</>}
      >
        <a href="#retrieval">Results <span aria-hidden="true">↓</span></a>
        <a href="#coverage">Earlier runs <span aria-hidden="true">↓</span></a>
        <a href="/research/retrieval-budgets">Read the analysis <span aria-hidden="true">→</span></a>
      </GuideHeader>
      <div className="wrap">
        <Retrieval />
        <h2 className={s.archive}>Earlier runs · 12 Dec 2026</h2>
        <Coverage />
        <aside className={s.related}>
          <strong>AgentMemory only</strong>
          <a href="/benchmarks#multi-hop">HotpotQA · Answer accuracy and cost&nbsp;<span aria-hidden="true">→</span></a>
        </aside>
        <PublishedRun />
      </div>
      <Directory />
    </ComparisonPage>
  );
}
