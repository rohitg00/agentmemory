import type { Metadata } from "next";
import { firsts, total } from "./retrieval";
import { FEED_PATH } from "./research";

export const SITE_TITLE = "AgentMemory | Local MCP memory server for AI coding agents";
export const SITE_DESCRIPTION =
  "AgentMemory is a local MCP memory server that lets Claude Code and Codex share project decisions. Explore the multi-hop retrieval study on HotpotQA.";

export const HOME_CARD = {
  title: "Persistent memory across your agents.",
  eyebrow: `First in ${firsts}/${total} local retrieval tests`,
};
export const HOME_CARD_ALT = `AgentMemory. ${HOME_CARD.title} ${HOME_CARD.eyebrow}.`;

const HOME_IMAGE = {
  url: "/opengraph-image",
  width: 1200,
  height: 630,
  type: "image/png",
  alt: HOME_CARD_ALT,
};

function ogCardUrl(page: PageMeta): string {
  const [title, subtitle] = page.eyebrow ? [page.title] : page.title.split(" | ");
  const label = page.eyebrow ?? subtitle ?? (page.path.startsWith("/vs/") ? "Comparison" : "");
  const query = new URLSearchParams({ title });
  if (label && label !== title) query.set("eyebrow", label);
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
    url: ogCardUrl(page),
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
