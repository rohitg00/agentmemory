import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { AGENTMEMORY, COMPETITORS, ROWS, getCompetitor } from "@/lib/compare";
import { getBuyingGuide } from "@/lib/buying-guides";
import { pageMetadata } from "@/lib/seo";
import { ComparisonPage } from "../ComparisonPage";
import { Coverage } from "../Coverage";
import { Retrieval } from "@/components/site/Retrieval";
import { hasLocalRun, labels, type Peer } from "../scores";
import { PublishedRun } from "../PublishedRun";
import { FactLink } from "../FactLink";
import { BuyingGuide } from "../BuyingGuide";
import s from "../vs.module.css";

const peerName = (slug: Peer) => slug === "supermemory" ? "Supermemory Local" : labels[slug];

export function generateStaticParams() {
  return COMPETITORS.map(({ slug }) => ({ slug }));
}

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const c = getCompetitor((await params).slug);
  if (!c) return {};
  const guide = getBuyingGuide(c.slug);
  const description = guide ? guide.chooseUs + " " + guide.chooseThem : hasLocalRun(c.slug)
    ? `AgentMemory led the archived ${peerName(c.slug)} run at all three retrieval cutoffs on HotpotQA and LoCoMo. Compare evidence coverage and setup.`
    : c.scenario;
  return pageMetadata({ path: `/vs/${c.slug}`, title: `AgentMemory vs ${c.name}`, description });
}

export default async function Page({ params }: Props) {
  const c = getCompetitor((await params).slug);
  if (!c) notFound();
  const guide = getBuyingGuide(c.slug);
  return (
    <ComparisonPage checkedOn={c.checkedOn}>
      <div className="wrap">
        <header className={s.intro}>
          <Link href="/vs#features"><span aria-hidden="true">←</span> All comparisons</Link>
          <h1>AgentMemory <span>vs</span> {c.name}</h1>
          <p>{guide?.title ?? c.scenario}</p>
          <nav className={s.shortcuts} aria-label="Jump to comparison">
            {guide && <>
              <a href="#same-job">Same-job example <span aria-hidden="true">↓</span></a>
              <a href="#monthly-cost">Monthly cost <span aria-hidden="true">↓</span></a>
              <a href="#switching">Switching <span aria-hidden="true">↓</span></a>
            </>}
            {hasLocalRun(c.slug) && <a href="#retrieval">Evidence coverage <span aria-hidden="true">↓</span></a>}
            <a href="#feature-comparison">Features and setup <span aria-hidden="true">↓</span></a>
          </nav>
        </header>
        {guide && <BuyingGuide guide={guide} />}
        {hasLocalRun(c.slug) ? (
          <>
            <Retrieval peer={peerName(c.slug)} />
            <h2 className={s.archive}>Earlier runs · 12 Dec 2026</h2>
            <Coverage peer={c.slug} />
          </>
        ) : (
          <p className={s.unmeasured}>We haven’t run {c.name} on our local test sets. <Link href="/vs">See measured comparisons</Link></p>
        )}
        <PublishedRun slug={c.slug} />
        <table role="table" className={s.table} id="feature-comparison">
          <caption className="sr-only">agentmemory and {c.name} compared</caption>
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">Topic</th>
              <th scope="col" role="columnheader">agentmemory</th>
              <th scope="col" role="columnheader">{c.name}</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            <tr role="row">
              <th scope="row" role="rowheader">When to choose</th>
              <td role="cell" data-tool="agentmemory">{c.chooseUs}</td>
              <td role="cell" data-tool={c.name}>{c.chooseThem}</td>
            </tr>
            {ROWS.map(({ key, label }) => (
              <tr role="row" key={key}>
                <th scope="row" role="rowheader">{label}</th>
                {[AGENTMEMORY, c].map((tool) => (
                  <td role="cell" data-tool={tool.name} key={tool.name}>
                    <FactLink fact={tool.rows[key]} label={tool.name + " " + label} />
                  </td>
                ))}
              </tr>
            ))}
            <tr role="row">
              <th scope="row" role="rowheader">Get started</th>
              <td role="cell" data-tool="agentmemory"><Link href="/#install">Install agentmemory →</Link></td>
              <td role="cell" data-tool={c.name}><a href={c.docs} target="_blank" rel="noreferrer">{c.name} docs ↗</a></td>
            </tr>
          </tbody>
        </table>
        <nav className={s.related} aria-label="Related comparisons">
          <strong>More {c.category.toLowerCase()}</strong>
          {COMPETITORS.filter((tool) => tool.category === c.category && tool.slug !== c.slug).slice(0, 3).map(({ slug, name }) => (
            <Link key={slug} href={"/vs/" + slug}>{name} <span aria-hidden="true">→</span></Link>
          ))}
          <Link href="/vs#features">All {COMPETITORS.length} comparisons <span aria-hidden="true">→</span></Link>
        </nav>
      </div>
    </ComparisonPage>
  );
}
