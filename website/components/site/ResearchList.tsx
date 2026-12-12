import Link from "next/link";
import { Nav } from "./Nav";
import { Footer } from "./Footer";
import {
  FEED_PATH,
  authorPath,
  categoryLabel,
  categoryPath,
  longDate,
  pageCount,
  pagePosts,
  postAuthor,
  postPath,
  usedCategories,
  type CategorySlug,
  type Post,
} from "@/lib/research";
import s from "./ResearchBlog.module.css";

export function RssLine() {
  return (
    <p className={s.rss}>
      <a href={FEED_PATH}>Get the RSS feed</a>
    </p>
  );
}

function Categories({ links }: { links: CategorySlug[] }) {
  return (
    <>
      [{" "}
      {links.map((c, i) => (
        <span key={c}>
          {i > 0 && ", "}
          <Link href={categoryPath(c)}>{categoryLabel(c)}</Link>
        </span>
      ))}{" "}
      ]
    </>
  );
}

function Entry({ post }: { post: Post }) {
  const author = postAuthor(post);
  return (
    <article className={s.entry}>
      <h2 className={s.entryTitle}>
        <Link href={postPath(post)}>{post.title}</Link>
      </h2>
      <p className={s.entryCats}>
        <Categories links={post.categories} />
      </p>
      <p className={s.entryByline}>
        <Link href={authorPath(author)}>{author.name}</Link>
        {author.x && (
          <>
            {" "}
            [{" "}
            <a href={`https://x.com/${author.x}`} target="_blank" rel="noreferrer">
              @{author.x}
            </a>{" "}
            ]
          </>
        )}
        {" | "}
        <time dateTime={post.date}>{longDate(post.date)}</time>
      </p>
      <p className={s.entrySummary}>
        {post.dek}{" "}
        <Link href={postPath(post)} aria-label={`Read ${post.title}`}>
          →
        </Link>
      </p>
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
        <div className="wrap">
          <div className={s.list}>
            <h1 className={s.listTitle}>{title}</h1>
            <RssLine />
            {intro && <p className={s.intro}>{intro}</p>}
            <nav className={s.filters} aria-label="Categories">
              <Link href="/research" aria-current={!active && basePath === "/research" ? "page" : undefined}>
                All
              </Link>
              {usedCategories().map((c) => (
                <span key={c.slug}>
                  {" | "}
                  <Link href={categoryPath(c.slug)} aria-current={active === c.slug ? "page" : undefined}>
                    {c.label}
                  </Link>
                </span>
              ))}
            </nav>
            {pagePosts(posts, page).map((post) => (
              <div key={post.slug}>
                <hr className={s.rule} />
                <Entry post={post} />
              </div>
            ))}
            <hr className={s.rule} />
            <Pagination page={page} total={pageCount(posts)} basePath={basePath} />
          </div>
        </div>
      </main>
      <Footer />
      {jsonLd && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />}
    </>
  );
}
