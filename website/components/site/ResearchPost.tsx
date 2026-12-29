import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { inline } from "@/lib/markdown";
import {
  agentContext,
  authorPath,
  bibtex,
  blockIds,
  categoryLabel,
  categoryPath,
  citingPapers,
  headingId,
  longDate,
  nextPost,
  postAuthor,
  postPath,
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

function ArticleTools({ post }: { post: Post }) {
  const context = agentContext(post);
  return (
    <div className={s.context}>
      <CopyButton text={context} className={s.copyContext} label="Copy for agent"
        labels={{ idle: "Copy for agent", done: "Context copied" }}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" aria-hidden>
          <rect x="5.5" y="5.5" width="8.5" height="9" rx="1.5" />
          <path d="M10.5 3.5v-.7c0-.8-.6-1.4-1.4-1.4H3.4C2.6 1.4 2 2 2 2.8v6c0 .8.6 1.4 1.4 1.4H4" />
        </svg>
      </CopyButton>
      <a href={postPath(post) + ".md"} download={post.slug + ".md"}>
        Markdown <span aria-hidden="true">↓</span>
      </a>
      <details>
        <summary>Preview<span className="sr-only"> agent context</span></summary>
        <pre>{context}</pre>
      </details>
    </div>
  );
}

function CodeSample({ text, label }: { text: string; label: string }) {
  return (
    <div className={s.cite}>
      <pre className={s.code} tabIndex={0}><code>{text}</code></pre>
      <CopyButton text={text} label={label} className={s.copy} />
    </div>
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
      return <CodeSample text={block.text} label="Copy example" />;
    case "cases":
      return (
        <fieldset className={s.cases}>
          <legend>{block.label}</legend>
          {block.cases.map((item, i) => (
            <Fragment key={item.label}>
              <label>
                <input type="radio" name={k} value={item.label} defaultChecked={i === 0} />
                {item.label}
              </label>
              <div>
                <p>{rich(item.result, k + i)}</p>
                <p>{rich(item.action, k + i + "-action")}</p>
              </div>
            </Fragment>
          ))}
        </fieldset>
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
  const next = nextPost(post);
  return (
    <>
      <Nav />
      <main className={s.postMain}>
        <div className={`wrap ${s.postGrid}`}>
          <article className={s.article}>
            <div className={s.postTools}>
              <nav className={s.crumbs} aria-label="Breadcrumb">
                <Link href="/research"><span aria-hidden>←</span>All articles</Link>
                {post.categories.map((c) => (
                  <Link key={c} href={categoryPath(c)}>{categoryLabel(c)}</Link>
                ))}
              </nav>
              <RssLine />
            </div>
            <header className={s.postHead}>
              <h1>{post.title}</h1>
              <p className={s.dek}>{post.dek}</p>
              <p className={s.postMeta}>
                <time dateTime={post.date}>{longDate(post.date)}</time>
                <Link href={authorPath(author)}>{author.name}</Link>
                <span>{readingMinutes(post)} min read</span>
              </p>
              <ArticleTools post={post} />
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
                  Sources{" · "}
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
                    <CodeSample text={post.reproduce.commands} label="Copy reproduction commands" />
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
                <CodeSample text={bibtex(post)} label="Copy BibTeX citation" />
              </section>
              {post.ps && <p className={s.ps}>ps: {rich(post.ps, "ps")}</p>}
              <Link className={s.nextPost} href={postPath(next)}>
                <span>Read next</span>
                <strong>{next.title} <span aria-hidden>→</span></strong>
                <p>{next.dek}</p>
              </Link>
              <nav className={s.postTools} aria-label="Further reading">
                <Link href="/research"><span aria-hidden>←</span>Research</Link>
                <Link href="/benchmarks">Benchmarks<span aria-hidden>→</span></Link>
              </nav>
            </div>
          </article>
          <aside className={s.rail}>
            <nav className={s.tocDesktop} aria-label="On this page" data-toc="">
              <p className={s.tocHead}>On this page</p>
              <TocLinks toc={toc} />
            </nav>
          </aside>
        </div>
      </main>
      <Footer />
      <TocSpy />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
    </>
  );
}
