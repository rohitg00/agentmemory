import type { Metadata } from "next";
import { FEED_PATH } from "./research";

export const SITE_TITLE = "AgentMemory | #1 in local HotpotQA and LoCoMo retrieval tests";
export const SITE_DESCRIPTION =
  "Share project memory across AI agents. AgentMemory ranked first for evidence coverage in six local comparisons on HotpotQA and LoCoMo against archived runs.";

const HOME_IMAGE = {
  url: "/opengraph-image",
  width: 1200,
  height: 630,
  type: "image/png",
  alt: SITE_TITLE,
};

function ogCardUrl(card: { eyebrow: string; title: string; description?: string }): string {
  const query = new URLSearchParams({ eyebrow: card.eyebrow, title: card.title });
  if (card.description) query.set("description", card.description);
  return `/og?${query}`;
}

export function homeOpenGraph(): NonNullable<Metadata["openGraph"]> {
  return {
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    type: "website",
    url: "/",
    siteName: "agentmemory",
    images: [HOME_IMAGE],
  };
}

export interface PageMeta {
  path: string;
  title: string;
  description: string;
  eyebrow?: string;
  canonical?: string;
  article?: { publishedTime: string; authors: string[]; tags: string[] };
}

export function pageMetadata(page: PageMeta): Metadata {
  const image = {
    url: ogCardUrl({ eyebrow: page.eyebrow ?? `agent-memory.dev${page.path}`, title: page.title, description: page.description }),
    width: 1200,
    height: 630,
    type: "image/png",
    alt: `${page.title} · agentmemory`,
  };
  const canonical = page.canonical ?? page.path;
  const shared = { title: page.title, description: page.description, url: canonical, siteName: "agentmemory", images: [image] };
  return {
    title: page.title,
    description: page.description,
    alternates: {
      canonical,
      ...(page.path === "/research" || page.path.startsWith("/research/") ? {
        types: { "text/markdown": page.path + ".md", "application/rss+xml": FEED_PATH },
      } : {}),
    },
    openGraph: page.article ? { ...shared, type: "article", ...page.article } : { ...shared, type: "website" },
    twitter: { card: "summary_large_image", title: page.title, description: page.description, images: [image] },
  };
}
