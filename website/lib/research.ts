import { MAINTAINER, RESEARCH, SITE_URL, type Paper } from "./site";
import { LLM_WIKI_V2 } from "./posts/llm-wiki-v2";
import { BEAT_GREP_FIRST } from "./posts/beat-grep-first";
import { MEMORY_IS_CONTEXT_TOO } from "./posts/memory-is-context-too";

export const CATEGORIES = [
  { slug: "research", label: "Research" },
  { slug: "engineering", label: "Engineering" },
  { slug: "benchmarks", label: "Benchmarks" },
  { slug: "product", label: "Product" },
] as const;

export type CategorySlug = (typeof CATEGORIES)[number]["slug"];

export interface Author {
  slug: string;
  name: string;
  url: string;
  bibtex: string;
  x?: string;
}

export const AUTHORS: Author[] = [{ slug: "rohit-ghumare", name: MAINTAINER.name, url: MAINTAINER.url, bibtex: "Ghumare, Rohit" }];

export interface Source {
  label: string;
  href: string;
}

export interface Bar {
  label: string;
  value: number;
  display: string;
  tone: "before" | "mid" | "after";
}

export interface BarChart {
  title: string;
  bars: Bar[];
  max?: number;
  caption: string;
}

export interface Point {
  label: string;
  cost: number;
  accuracy: number;
  href: string;
  place?: "below";
}

export interface ScatterChart {
  title: string;
  xLabel: string;
  yLabel: string;
  xTicks: number[];
  yTicks: number[];
  points: Point[];
  caption: string;
  sources: Source[];
}

export interface DiagramPanel {
  title: string;
  agents: string[];
  stores: string[];
  note: string;
}

export interface Diagram {
  title: string;
  panels: DiagramPanel[];
  caption: string;
}

export type Block =
  | { kind: "p"; text: string }
  | { kind: "h2"; text: string }
  | { kind: "h3"; text: string }
  | { kind: "list"; items: string[]; ordered?: boolean }
  | { kind: "bars"; chart: BarChart }
  | { kind: "scatter"; chart: ScatterChart }
  | { kind: "diagram"; diagram: Diagram }
  | { kind: "table"; caption: string; head: string[]; rows: string[][] }
  | { kind: "code"; text: string; lang?: string }
  | { kind: "quote"; text: string; cite: string }
  | { kind: "papers"; cites: Paper["cites"] };

export interface Reproduce {
  intro: string;
  commands?: string;
  links: Source[];
}

export interface Post {
  slug: string;
  title: string;
  dek: string;
  date: string;
  order: number;
  categories: CategorySlug[];
  author: string;
  tags: string[];
  epigraph?: { text: string; cite: string };
  canonicalUrl?: string;
  basedOn?: Source[];
  body: Block[];
  references: Source[];
  reproduce?: Reproduce;
  ps?: string;
}

export const POSTS: Post[] = [LLM_WIKI_V2, BEAT_GREP_FIRST, MEMORY_IS_CONTEXT_TOO].sort(
  (a, b) => b.date.localeCompare(a.date) || b.order - a.order,
);

export const PAGE_SIZE = 10;
export const FEED_PATH = "/research/feed.xml";
export const RESEARCH_DESCRIPTION =
  "Engineering notes, methods and measurements from building agentmemory. Every number in a post links to the pull request, issue or test it came from.";

export function postPath(post: Post): string {
  return `/research/${post.slug}`;
}

export function postUrl(post: Post): string {
  return `${SITE_URL}${postPath(post)}`;
}

export function getPost(slug: string): Post | undefined {
  return POSTS.find((p) => p.slug === slug);
}

export function getAuthor(slug: string): Author | undefined {
  return AUTHORS.find((a) => a.slug === slug);
}

export function postAuthor(post: Post): Author {
  const author = getAuthor(post.author);
  if (!author) throw new Error(`unknown author ${post.author}`);
  return author;
}

export function authorPath(author: Author): string {
  return `/research/author/${author.slug}`;
}

export function usedCategories() {
  return CATEGORIES.filter((c) => POSTS.some((p) => p.categories.includes(c.slug)));
}

export function getCategory(slug: string) {
  return usedCategories().find((c) => c.slug === slug);
}

export function categoryPath(slug: CategorySlug): string {
  return `/research/category/${slug}`;
}

export function categoryLabel(slug: CategorySlug): string {
  return CATEGORIES.find((c) => c.slug === slug)?.label ?? slug;
}

export function pageCount(posts: Post[]): number {
  return Math.max(1, Math.ceil(posts.length / PAGE_SIZE));
}

export function pagePosts(posts: Post[], page: number): Post[] {
  return posts.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
}

export function parsePage(value: string | string[] | undefined, total: number): number | null {
  if (value === undefined) return 1;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
  const page = Number(value);
  return page <= total ? page : null;
}

export function researchPaths(): string[] {
  return [
    "/research",
    ...usedCategories().map((c) => categoryPath(c.slug)),
    ...AUTHORS.filter((a) => POSTS.some((p) => p.author === a.slug)).map(authorPath),
    ...POSTS.map(postPath),
  ];
}

export function longDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

export function headingId(text: string): string {
  return text
    .toLowerCase()
    .replace(/\[\^\d+\]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export interface TocEntry {
  id: string;
  text: string;
  children: { id: string; text: string }[];
}

export function blockIds(post: Post): Map<number, string> {
  const ids = new Map<number, string>();
  const seen = new Set(["reproduce-this", "references", "cite-this-article"]);
  let parent = "";
  post.body.forEach((b, i) => {
    if (b.kind !== "h2" && b.kind !== "h3") return;
    const base = b.kind === "h2" ? headingId(b.text) : `${parent}-${headingId(b.text)}`;
    if (b.kind === "h2") parent = base;
    let id = base;
    for (let n = 2; seen.has(id); n++) id = `${base}-${n}`;
    seen.add(id);
    ids.set(i, id);
  });
  return ids;
}

export function postToc(post: Post): TocEntry[] {
  const ids = blockIds(post);
  const toc: TocEntry[] = [];
  post.body.forEach((b, i) => {
    const id = ids.get(i);
    if (!id || (b.kind !== "h2" && b.kind !== "h3")) return;
    if (b.kind === "h2") toc.push({ id, text: b.text, children: [] });
    else if (toc.length) toc[toc.length - 1].children.push({ id, text: b.text });
  });
  if (post.reproduce) toc.push({ id: "reproduce-this", text: "Reproduce this", children: [] });
  if (post.references.length) toc.push({ id: "references", text: "References", children: [] });
  toc.push({ id: "cite-this-article", text: "Cite this article", children: [] });
  return toc;
}

function blockText(b: Block): string {
  switch (b.kind) {
    case "list":
      return b.items.join(" ");
    case "bars":
    case "scatter":
      return `${b.chart.title} ${b.chart.caption}`;
    case "diagram":
      return [b.diagram.title, ...b.diagram.panels.flatMap((p) => [p.title, p.note]), b.diagram.caption].join(" ");
    case "table":
      return [b.caption, ...b.head, ...b.rows.flat()].join(" ");
    case "papers":
      return "";
    default:
      return b.text;
  }
}

export function readingMinutes(post: Post): number {
  const words = [post.dek, ...post.body.map(blockText)].join(" ").split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 230));
}

export function citingPapers(cites: Paper["cites"]): Paper[] {
  return RESEARCH.filter((p) => p.cites === cites);
}

export function scatterPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

export function bibtex(post: Post): string {
  const url = post.canonicalUrl ?? postUrl(post);
  return [
    `@article{${post.slug},`,
    `  title = {${post.title}},`,
    `  author = {${postAuthor(post).bibtex}},`,
    `  year = {${post.date.slice(0, 4)}},`,
    `  url = {${url}},`,
    `  date = {${post.date}}`,
    "}",
  ].join("\n");
}

const FOOTNOTE = /\[\^(\d+)\]/g;

function mdText(text: string): string {
  return text.replace(FOOTNOTE, "[$1]");
}

function blockMarkdown(b: Block): string {
  switch (b.kind) {
    case "p":
      return mdText(b.text);
    case "h2":
      return `## ${mdText(b.text)}`;
    case "h3":
      return `### ${mdText(b.text)}`;
    case "list":
      return b.items.map((item, i) => `${b.ordered ? `${i + 1}.` : "-"} ${mdText(item)}`).join("\n");
    case "code":
      return ["```" + (b.lang ?? ""), b.text, "```"].join("\n");
    case "quote":
      return `> ${mdText(b.text)}\n>\n> ${b.cite}`;
    case "bars":
      return [
        `**${b.chart.title}**`,
        "",
        "| Measurement | Value |",
        "|---|---|",
        ...b.chart.bars.map((bar) => `| ${bar.label} | ${bar.display} |`),
        "",
        mdText(b.chart.caption),
      ].join("\n");
    case "scatter":
      return [
        `**${b.chart.title}**`,
        "",
        `| System | ${b.chart.yLabel} | ${b.chart.xLabel} |`,
        "|---|---|---|",
        ...b.chart.points.map((p) => `| [${p.label}](${p.href}) | ${scatterPercent(p.accuracy)} | $${p.cost.toFixed(2)} |`),
        "",
        mdText(b.chart.caption),
        "",
        `Sources: ${b.chart.sources.map((s) => `[${s.label}](${s.href})`).join(" · ")}`,
      ].join("\n");
    case "diagram":
      return [
        `**${b.diagram.title}**`,
        "",
        ...b.diagram.panels.map((p) => `- ${p.title}: ${p.agents.join(", ")} → ${p.stores.join(", ")}. ${mdText(p.note)}`),
        "",
        mdText(b.diagram.caption),
      ].join("\n");
    case "table":
      return [
        `**${b.caption}**`,
        "",
        `| ${b.head.join(" | ")} |`,
        `|${b.head.map(() => "---").join("|")}|`,
        ...b.rows.map((r) => `| ${r.map(mdText).join(" | ")} |`),
      ].join("\n");
    case "papers":
      return citingPapers(b.cites)
        .map((p) => `- [${p.title}](${p.href}), ${p.authors}, ${p.venue}, ${p.date}.${p.quote ? ` "${p.quote}"` : ""}`)
        .join("\n");
  }
}

export function postMarkdown(post: Post): string {
  const author = postAuthor(post);
  const lines = [`# ${post.title}`, "", `${longDate(post.date)} · ${author.name} (${author.url}) · ${readingMinutes(post)} min read`, "", post.dek, ""];
  if (post.epigraph) lines.push(`> ${post.epigraph.text}`, ">", `> ${post.epigraph.cite}`, "");
  if (post.canonicalUrl) lines.push(`Original: ${post.canonicalUrl}`, "");
  for (const b of post.body) lines.push(blockMarkdown(b), "");
  if (post.reproduce) {
    lines.push("## Reproduce this", "", post.reproduce.intro, "");
    if (post.reproduce.commands) lines.push("```sh", post.reproduce.commands, "```", "");
    lines.push(...post.reproduce.links.map((l) => `- [${l.label}](${l.href})`), "");
  }
  if (post.references.length) {
    lines.push("## References", "", ...post.references.map((r, i) => `${i + 1}. [${r.label}](${r.href})`), "");
  }
  lines.push("## Cite this article", "", "```bibtex", bibtex(post), "```", "");
  if (post.ps) lines.push(`ps: ${mdText(post.ps)}`, "");
  lines.push(`HTML version: ${postUrl(post)}`, "");
  return lines.join("\n");
}

export function researchIndexMarkdown(): string {
  return [
    "# Research",
    "",
    RESEARCH_DESCRIPTION,
    "",
    `RSS feed: ${SITE_URL}${FEED_PATH}`,
    "",
    ...POSTS.flatMap((p) => [
      `## [${p.title}](${postUrl(p)})`,
      "",
      `[ ${p.categories.map(categoryLabel).join(", ")} ] ${postAuthor(p).name} | ${longDate(p.date)}`,
      "",
      p.dek,
      "",
    ]),
    `HTML version: ${SITE_URL}/research`,
    "",
  ].join("\n");
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function rssDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toUTCString();
}

export function researchFeed(): string {
  const items = POSTS.map((p) =>
    [
      "    <item>",
      `      <title>${xmlEscape(p.title)}</title>`,
      `      <link>${postUrl(p)}</link>`,
      `      <guid isPermaLink="true">${postUrl(p)}</guid>`,
      `      <pubDate>${rssDate(p.date)}</pubDate>`,
      `      <dc:creator>${xmlEscape(postAuthor(p).name)}</dc:creator>`,
      ...p.categories.map((c) => `      <category>${xmlEscape(categoryLabel(c))}</category>`),
      `      <description>${xmlEscape(p.dek)}</description>`,
      "    </item>",
    ].join("\n"),
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    "  <channel>",
    "    <title>agentmemory research</title>",
    `    <link>${SITE_URL}/research</link>`,
    `    <atom:link href="${SITE_URL}${FEED_PATH}" rel="self" type="application/rss+xml"/>`,
    `    <description>${xmlEscape(RESEARCH_DESCRIPTION)}</description>`,
    "    <language>en</language>",
    `    <lastBuildDate>${rssDate(POSTS[0].date)}</lastBuildDate>`,
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
}
