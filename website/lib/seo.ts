import type { Metadata } from "next";

export const SITE_DESCRIPTION =
  "Persistent memory for AI coding agents. agentmemory captures what your agent did, keeps it on your machine, and hands the right context back in the next session. Open source, Apache-2.0.";

const HOME_IMAGE = {
  url: "/opengraph-image",
  width: 1200,
  height: 630,
  type: "image/png",
  alt: "agentmemory: memory that outlives the session",
};

function ogCardUrl(card: { eyebrow: string; title: string; description?: string }): string {
  const query = new URLSearchParams({ eyebrow: card.eyebrow, title: card.title });
  if (card.description) query.set("description", card.description);
  return `/og?${query}`;
}

export function homeOpenGraph(): NonNullable<Metadata["openGraph"]> {
  return {
    title: "agentmemory",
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
    alternates: { canonical },
    openGraph: page.article ? { ...shared, type: "article", ...page.article } : { ...shared, type: "website" },
    twitter: { card: "summary_large_image", title: page.title, description: page.description, images: [image] },
  };
}
