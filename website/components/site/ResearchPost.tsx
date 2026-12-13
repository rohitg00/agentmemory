import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { inline } from "@/lib/markdown";
import {
  authorPath,
  bibtex,
  blockIds,
  categoryLabel,
  categoryPath,
  citingPapers,
  headingId,
  longDate,
  postAuthor,
  postToc,
  readingMinutes,
  type Block,
  type Post,
  type TocEntry,
} from "@/lib/research";
import { Nav } from "./Nav";
import { Footer } from "./Footer";
import { PaperList } from "./Research";
import { BarRows, Figure, Scatter } from "./ResearchCharts";
import { RssLine } from "./ResearchList";
import { CopyButton, TocSpy } from "./client";
import s from "./ResearchBlog.module.css";

function rich(text: string, key: string): ReactNode[] {
  return text.split(/(\[\^\d+\])/).flatMap<ReactNode>((part, i) => {
    const ref = part.match(/^\[\^(\d+)\]$/);
    if (!ref) return inline(part, `${key}-${i}`);
    return [
      <sup key={`${key}-${i}`} className={s.fn}>
        <a href={`#ref-${ref[1]}`} aria-label={`Reference ${ref[1]}`}>
          [{ref[1]}]
        </a>
      </sup>,
    ];
  });
}

function Heading({ level, text, id = headingId(text) }: { level: 2 | 3; text: string; id?: string }) {
  const Tag = level === 2 ? "h2" : "h3";
  return (
    <Tag id={id} className={s.anchor}>
      <a href={`#${id}`}>{rich(text, id)}</a>
    </Tag>
  );
}

function BlockView({ block, k, id }: { block: Block; k: string; id?: string }) {
  switch (block.kind) {
    case "p":
      return <p>{rich(block.text, k)}</p>;
    case "h2":
      return <Heading level={2} text={block.text} id={id} />;
    case "h3":
      return <Heading level={3} text={block.text} id={id} />;
    case "list": {
      const items = block.items.map((item, i) => <li key={i}>{rich(item, `${k}-${i}`)}</li>);
      return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
    }
    case "code":
      return (
        <pre className={s.code}>
          <code>{block.text}</code>
        </pre>
      );
    case "quote":
      return (
        <figure className={s.quote}>
          <blockquote>
            <p>{rich(block.text, k)}</p>
          </blockquote>
          <figcaption>{block.cite}</figcaption>
        </figure>
      );
    case "barViews":
      return (
        <fieldset className={s.views} aria-label={block.label}>
          {block.views.map(({ label, chart }, i) => (
            <Fragment key={label}>
              <label>
                <input type="radio" name={k} value={label} defaultChecked={i === 0} />
                {label}
              </label>
              <Figure caption={rich(chart.caption, `${k}-${i}`)}>
                <BarRows chart={chart} />
              </Figure>
            </Fragment>
          ))}
        </fieldset>
      );
    case "bars":
      return (
        <Figure caption={rich(block.chart.caption, k)}>
          <BarRows chart={block.chart} />
        </Figure>
      );
    case "scatter":
      return (
        <Figure caption={rich(block.chart.caption, k)}>
          <Scatter chart={block.chart} id={k} />
        </Figure>
      );
    case "table":
      return (
        <div className={s.tableWrap} role="region" aria-label={block.caption} tabIndex={0}>
          <table className={s.table} data-compact={block.compact || undefined}>
            <caption>{block.caption}</caption>
            <thead>
              <tr>
                {block.head.map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) =>
                    j === 0 ? (
                      <th key={j} scope="row">
                        {rich(cell, `${k}-${i}-${j}`)}
                      </th>
                    ) : (
                      <td key={j}>{rich(cell, `${k}-${i}-${j}`)}</td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "papers":
      return <PaperList papers={citingPapers(block.cites)} compact />;
  }
}

function TocLinks({ toc }: { toc: TocEntry[] }) {
  return (
    <ol className={s.tocList}>
      {toc.map((entry) => (
        <li key={entry.id}>
          <a href={`#${entry.id}`}>{entry.text.replace(/\[\^\d+\]/g, "")}</a>
          {entry.children.length > 0 && (
            <ol>
              {entry.children.map((child) => (
                <li key={child.id}>
                  <a href={`#${child.id}`}>{child.text}</a>
                </li>
              ))}
            </ol>
          )}
        </li>
      ))}
    </ol>
  );
}

export function ResearchPost({ post, jsonLd }: { post: Post; jsonLd: string }) {
  const author = postAuthor(post);
  const toc = postToc(post);
  const ids = blockIds(post);
  const cite = bibtex(post);
  return (
    <>
      <Nav />
      <main className={s.postMain}>
        <div className={`wrap ${s.postGrid}`}>
          <aside className={s.rail}>
            <nav className={s.tocDesktop} aria-label="On this page" data-toc="">
              <p className={s.tocHead}>On this page</p>
              <TocLinks toc={toc} />
            </nav>
          </aside>
          <article className={s.article}>
            <div className={s.postTools}>
              <nav className={s.crumbs} aria-label="Breadcrumb">
                <Link href="/research">← All articles</Link>
                {post.categories.map((c) => (
                  <Link key={c} href={categoryPath(c)}>{categoryLabel(c)}</Link>
                ))}
              </nav>
              <RssLine />
            </div>
            <header className={s.postHead}>
              <p className={s.postMeta}>
                <time dateTime={post.date}>{longDate(post.date)}</time>
                {" · "}
                <Link href={authorPath(author)}>{author.name}</Link>
                {" · "}
                {readingMinutes(post)} min read
              </p>
              <h1>{post.title}</h1>
              <p className={s.dek}>{post.dek}</p>
              {post.epigraph && (
                <figure className={s.epigraph}>
                  <blockquote>
                    <p>{post.epigraph.text}</p>
                  </blockquote>
                  <figcaption>{post.epigraph.cite}</figcaption>
                </figure>
              )}
              {post.basedOn && (
                <p className={s.original}>
                  Read the original:{" "}
                  {post.basedOn.map((src, i) => (
                    <span key={src.href}>
                      {i > 0 && " · "}
                      <a href={src.href} target="_blank" rel="noreferrer">
                        {src.label}
                      </a>
                    </span>
                  ))}
                </p>
              )}
            </header>
            <details className={s.tocMobile}>
              <summary>On this page</summary>
              <TocLinks toc={toc} />
            </details>
            <div className={s.prose}>
              {post.body.map((b, i) => (
                <BlockView key={i} block={b} k={`b${i}`} id={ids.get(i)} />
              ))}
              {post.reproduce && (
                <section className={s.reproduce} aria-labelledby="reproduce-this">
                  <Heading level={2} text="Reproduce this" />
                  <p>{rich(post.reproduce.intro, "repro")}</p>
                  {post.reproduce.commands && (
                    <pre className={s.code}>
                      <code>{post.reproduce.commands}</code>
                    </pre>
                  )}
                  <ul>
                    {post.reproduce.links.map((l) => (
                      <li key={l.href + l.label}>
                        <a href={l.href} download={l.href.endsWith(".json") || undefined} target="_blank" rel="noreferrer">
                          {l.label}
                        </a>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {post.references.length > 0 && (
                <section aria-labelledby="references">
                  <Heading level={2} text="References" />
                  <ol className={s.refs}>
                    {post.references.map((r, i) => (
                      <li key={r.href + i} id={`ref-${i + 1}`}>
                        <a href={r.href} target="_blank" rel="noreferrer">
                          {r.label}
                        </a>
                      </li>
                    ))}
                  </ol>
                </section>
              )}
              <section aria-labelledby="cite-this-article">
                <Heading level={2} text="Cite this article" />
                <div className={s.cite}>
                  <pre className={s.code}>
                    <code>{cite}</code>
                  </pre>
                  <CopyButton text={cite} label="Copy BibTeX citation" className={s.copy} />
                </div>
              </section>
              {post.ps && <p className={s.ps}>ps: {rich(post.ps, "ps")}</p>}
              <nav className={s.postTools} aria-label="Further reading">
                <Link href="/research">← All articles</Link>
                <Link href="/benchmarks">Current benchmarks →</Link>
              </nav>
            </div>
          </article>
        </div>
      </main>
      <Footer />
      <TocSpy />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
    </>
  );
}
