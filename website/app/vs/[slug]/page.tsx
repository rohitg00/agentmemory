import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { AGENTMEMORY, COMPETITORS, ROWS, getCompetitor } from "@/lib/compare";
import { pageMetadata } from "@/lib/seo";
import { ComparisonPage } from "../ComparisonPage";
import { Coverage } from "../Coverage";
import { hasLocalRun } from "../scores";
import { PublishedRun } from "../PublishedRun";
import { FactLink } from "../FactLink";
import s from "../vs.module.css";

export function generateStaticParams() {
  return COMPETITORS.map(({ slug }) => ({ slug }));
}

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const c = getCompetitor((await params).slug);
  if (!c) return {};
  return pageMetadata({ path: `/vs/${c.slug}`, title: `agentmemory vs ${c.name}`, description: c.scenario });
}

export default async function Page({ params }: Props) {
  const c = getCompetitor((await params).slug);
  if (!c) notFound();
  return (
    <ComparisonPage>
      <div className="wrap">
        <header className={s.intro}>
          <Link href="/vs#features"><span aria-hidden="true">←</span> All comparisons</Link>
          <h1>agentmemory <span>vs</span> {c.name}</h1>
          <p>{c.scenario}</p>
        </header>
        {hasLocalRun(c.slug) ? (
          <Coverage peer={c.slug} />
        ) : (
          <p className={s.unmeasured}>We haven’t run {c.name} on our local test sets. <Link href="/vs">See measured comparisons</Link></p>
        )}
        <PublishedRun slug={c.slug} />
        <table className={s.table} id="feature-comparison">
          <caption className="sr-only">agentmemory and {c.name} compared</caption>
          <thead><tr><th scope="col">Topic</th><th scope="col">agentmemory</th><th scope="col">{c.name}</th></tr></thead>
          <tbody>
            <tr>
              <th scope="row">When to choose</th>
              <td data-tool="agentmemory">{c.chooseUs}</td>
              <td data-tool={c.name}>{c.chooseThem}</td>
            </tr>
            {ROWS.map(({ key, label }) => (
              <tr key={key}>
                <th scope="row">{label}</th>
                {[AGENTMEMORY, c].map((tool) => (
                  <td data-tool={tool.name} key={tool.name}>
                    <FactLink fact={tool.rows[key]} label={tool.name + " " + label} />
                  </td>
                ))}
              </tr>
            ))}
            <tr>
              <th scope="row">Get started</th>
              <td data-tool="agentmemory"><Link href="/#install">Install agentmemory →</Link></td>
              <td data-tool={c.name}><a href={c.docs} target="_blank" rel="noreferrer">{c.name} docs ↗</a></td>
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
