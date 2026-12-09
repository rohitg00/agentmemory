import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ResearchListPage } from "@/components/site/ResearchList";
import { POSTS, RESEARCH_DESCRIPTION, pageCount, parsePage } from "@/lib/research";
import { blogJsonLd, jsonLdScript } from "@/lib/jsonld";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  path: "/research",
  title: "Research",
  description: RESEARCH_DESCRIPTION,
});

export default async function Page({ searchParams }: { searchParams: Promise<{ page?: string | string[] }> }) {
  const page = parsePage((await searchParams).page, pageCount(POSTS));
  if (page === null) notFound();
  return <ResearchListPage title="Research" posts={POSTS} page={page} basePath="/research" jsonLd={jsonLdScript(blogJsonLd())} />;
}
