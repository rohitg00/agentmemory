import type { Metadata } from "next";
import { Matchup } from "./Matchup";
import { COMPETITORS } from "@/lib/compare";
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

export default function Page() {
  return (
    <ComparisonPage>
      <Matchup count={COMPETITORS.length} />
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
