import type { Metadata } from "next";

export const SITE_DESCRIPTION =
  "Persistent memory for AI coding agents. agentmemory captures what your agent did, keeps it on your machine, and hands the right context back in the next session. Open source, Apache-2.0.";

const OG_IMAGE = {
  url: "/opengraph-image",
  width: 1200,
  height: 630,
  type: "image/png",
  alt: "agentmemory: memory that outlives the session",
};

export function openGraph(path: string): NonNullable<Metadata["openGraph"]> {
  return {
    title: "agentmemory",
    description: SITE_DESCRIPTION,
    type: "website",
    url: path,
    siteName: "agentmemory",
    images: [OG_IMAGE],
  };
}
