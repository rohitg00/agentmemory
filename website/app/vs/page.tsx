import type { Metadata } from "next";
import { Matchup } from "./Matchup";
import { COMPETITORS } from "@/lib/compare";
import { pageMetadata } from "@/lib/seo";
import { Retrieval } from "@/components/site/Retrieval";
import { Coverage } from "./Coverage";
import { PublishedRun } from "./PublishedRun";
import { Directory } from "./Directory";
import { ComparisonPage } from "./ComparisonPage";
import { BuyingGuideIndex } from "./BuyingGuide";
import s from "./vs.module.css";

export const metadata: Metadata = pageMetadata({
  path: "/vs",
  title: "Compare AI memory tools: setup, costs and retrieval",
  description: "Choose between AgentMemory, Mem0, Supermemory and Claude Code memory with sourced workflows, pricing and migration guides. Explore archived retrieval results.",
});

export default function Page() {
  return (
    <ComparisonPage>
      <Matchup count={COMPETITORS.length} />
      <div className="wrap">
        <BuyingGuideIndex />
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
