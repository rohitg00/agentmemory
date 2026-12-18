import Link from "next/link";
import { BudgetFigure } from "./BudgetFigure";
import { GuideHeader } from "./GuideHeader";
import { Nav } from "./Nav";
import { Footer } from "./Footer";
import {
  FEED_PATH,
  RESEARCH_CATALOG,
  RESEARCH_DESCRIPTION,
  authorPath,
  categoryLabel,
  categoryPath,
  longDate,
  pageCount,
  pagePosts,
  postAuthor,
  postPath,
  readingMinutes,
  usedCategories,
  type CategorySlug,
  type Post,
} from "@/lib/research";
import s from "./ResearchBlog.module.css";

export function RssLine() {
  return (
    <a className={s.rss} href={FEED_PATH}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
        <circle cx="3" cy="13" r="1" fill="currentColor" />
        <path d="M2.5 7.5a6 6 0 016 6m-6-11a11 11 0 0111 11" />
      </svg>
      RSS feed
    </a>
  );
}

function RecoveryFigure() {
  return (
    <figure className={s.recovery}>
      <figcaption>After restart <span>29 workspace jobs</span></figcaption>
      <div>
        <svg viewBox="0 0 112 88" aria-hidden>
          {Array.from({ length: 28 }, (_, i) => (
            <rect key={i} x={i % 7 * 16} y={Math.floor(i / 7) * 16} width="13" height="13" rx="1" fill="currentColor" />
          ))}
          <rect x="1" y="73" width="11" height="11" rx="1" strokeWidth="2" stroke="var(--ink)" fill="none" />
          <path d="M19 79H108" stroke="var(--muted)" strokeDasharray="2 3"/>
        </svg>
        <dl>
          <div><dt>28 completed</dt><dd>All retries recognized</dd></div>
          <div><dt>1 in progress</dt><dd>Checkpoint recovered</dd></div>
        </dl>
      </div>
    </figure>
  );
}

function Entry({ post, first }: { post: Post; first: boolean }) {
  const author = postAuthor(post);
  const featured = first && (post.slug === "retrieval-budgets" || post.slug === "retrying-agent-jobs");
  return (
    <article className={s.entry} data-featured={featured || undefined}>
      <div className={s.entryMeta}>
        <time dateTime={post.date}>{longDate(post.date)}</time>
        <span>{readingMinutes(post)} min read</span>
      </div>
      <div>
        <h2 className={s.entryTitle}>
          <Link href={postPath(post)}>{post.title}{featured && <span aria-hidden="true"> ↗</span>}</Link>
        </h2>
        <p className={s.entrySummary}>{post.dek}</p>
        <div className={s.entryByline}>
          <Link href={authorPath(author)}>{author.name}</Link>
          {author.x && <a href={`https://x.com/${author.x}`} target="_blank" rel="noreferrer">@{author.x}</a>}
          {post.categories.map((c) => <Link key={c} href={categoryPath(c)}>{categoryLabel(c)}</Link>)}
        </div>
      </div>
      {featured ? (post.slug === "retrieval-budgets" ? <BudgetFigure /> : <RecoveryFigure />) : (
        <Link className={s.read} href={postPath(post)} aria-label={`Read ${post.title}`}>Read article <span aria-hidden>→</span></Link>
      )}
    </article>
  );
}

function Pagination({ page, total, basePath }: { page: number; total: number; basePath: string }) {
  if (total <= 1) return null;
  const href = (n: number) => (n === 1 ? basePath : `${basePath}?page=${n}`);
  return (
    <nav className={s.pagination} aria-label="Pagination">
      {page > 1 ? <Link href={href(page - 1)}>← Previous</Link> : <span aria-hidden="true">← Previous</span>}
      <span className={s.pages}>
        {Array.from({ length: total }, (_, i) => i + 1).map((n) =>
          n === page ? (
            <span key={n} aria-current="page">
              {n}
            </span>
          ) : (
            <Link key={n} href={href(n)}>
              {n}
            </Link>
          ),
        )}
      </span>
      {page < total ? <Link href={href(page + 1)}>Next →</Link> : <span aria-hidden="true">Next →</span>}
    </nav>
  );
}

export function ResearchListPage({
  title,
  intro,
  posts,
  page,
  basePath,
  active,
  jsonLd,
}: {
  title: string;
  intro?: string;
  posts: Post[];
  page: number;
  basePath: string;
  active?: CategorySlug;
  jsonLd?: string;
}) {
  return (
    <>
      <Nav />
      <main className={s.listMain}>
        <GuideHeader
          eyebrow="AgentMemory journal"
          illustration="signal"
          title={title}
          lede={intro ?? RESEARCH_DESCRIPTION}
        >
          <Link href="/benchmarks">Explore benchmarks <span aria-hidden>→</span></Link>
          <a href={basePath + ".md" + (page > 1 ? `?page=${page}` : "")} download>Markdown <span aria-hidden>↓</span></a>
          <a href={RESEARCH_CATALOG}>Article index <span className="mono">JSON</span></a>
          <RssLine />
        </GuideHeader>
        <div className="wrap">
          <nav className={s.filters} aria-label="Categories">
            <Link href="/research" aria-current={!active && basePath === "/research" ? "page" : undefined}>
              All
            </Link>
            {usedCategories().map((c) => (
              <Link key={c.slug} href={categoryPath(c.slug)} aria-current={active === c.slug ? "page" : undefined}>
                {c.label}
              </Link>
            ))}
            <span>{posts.length} {posts.length === 1 ? "article" : "articles"}</span>
          </nav>
          {pagePosts(posts, page).map((post, index) => (
            <div key={post.slug}>
              <hr className={s.rule} />
              <Entry post={post} first={index === 0} />
            </div>
          ))}
          <hr className={s.rule} />
          <Pagination page={page} total={pageCount(posts)} basePath={basePath} />
        </div>
      </main>
      <Footer />
      {jsonLd && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />}
    </>
  );
}
