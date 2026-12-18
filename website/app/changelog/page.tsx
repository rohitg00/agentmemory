import type { Metadata } from "next";
import changelog from "@/lib/generated-changelog.json" with { type: "json" };
import { DocPage, Prose } from "@/components/site/Doc";
import { TocSpy } from "@/components/site/client";
import { Markdown } from "@/lib/markdown";
import { src } from "@/lib/site";
import s from "./changelog.module.css";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  path: "/changelog",
  title: "Changelog",
  description: "Every agentmemory release: what changed, what was fixed, and what to do when you upgrade.",
});

interface Release {
  version: string;
  date: string;
  body: string;
}

function formatDate(d: string) {
  if (!d) return "";
  const date = new Date(`${d}T00:00:00Z`);
  return date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

export default function ChangelogPage() {
  const releases = changelog as Release[];
  const index = (
    <ul>
      {releases.map((r) => (
        <li key={r.version}>
          <a href={`#v${r.version}`}>
            <span className="mono">v{r.version}</span>
            {r.date && <time dateTime={r.date}>{formatDate(r.date)}</time>}
          </a>
        </li>
      ))}
    </ul>
  );
  return (
    <DocPage
      illustration="history"
      eyebrow="Release notes"
      title="Changelog"
      lede={<>Upgrade notes, fixes and new features from the latest {releases.length} releases.</>}
      actions={<a href={src.changelog}>Full changelog on GitHub <span aria-hidden>↗</span></a>}
    >
      <div className={s.layout}>
        <nav className={s.toc} aria-label="Releases" data-toc="">
          <span className="mono">Releases</span>
          {index}
        </nav>
        <details className={s.jump}>
          <summary>Jump to a release</summary>
          {index}
        </details>
        <TocSpy />
        <div className={s.releases}>
          {releases.map((r, i) => (
            <article key={r.version} id={`v${r.version}`} className={s.release}>
              <header className={s.head}>
                <h2>
                  <a href={`#v${r.version}`}>v{r.version}</a>
                </h2>
                {i === 0 && <span className="eyebrow">Latest</span>}
                {r.date && (
                  <time className="mono" dateTime={r.date}>
                    {formatDate(r.date)}
                  </time>
                )}
              </header>
              <Prose>
                <Markdown source={r.body} idPrefix={`v${r.version}`} />
              </Prose>
            </article>
          ))}
          <p className={s.more}>
            <a className="btn btn-ghost" href={src.releases} target="_blank" rel="noreferrer">
              All releases on GitHub
            </a>
          </p>
        </div>
      </div>
    </DocPage>
  );
}
