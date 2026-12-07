import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ResearchListPage } from "@/components/site/ResearchList";
import { AUTHORS, POSTS, authorPath, getAuthor, pageCount, parsePage } from "@/lib/research";
import { pageMetadata } from "@/lib/seo";

export function generateStaticParams() {
  return AUTHORS.filter((a) => POSTS.some((p) => p.author === a.slug)).map((a) => ({ slug: a.slug }));
}

export const dynamicParams = false;

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const author = getAuthor((await params).slug);
  if (!author) return {};
  return pageMetadata({
    path: authorPath(author),
    title: `Research by ${author.name}`,
    description: `agentmemory research posts by ${author.name}.`,
    eyebrow: "Research · Author",
  });
}

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  const author = getAuthor((await params).slug);
  if (!author) notFound();
  const posts = POSTS.filter((p) => p.author === author.slug);
  const page = parsePage((await searchParams).page, pageCount(posts));
  if (page === null) notFound();
  return (
    <ResearchListPage
      title={author.name}
      intro={`Posts by ${author.name}, maintainer of agentmemory.`}
      posts={posts}
      page={page}
      basePath={authorPath(author)}
    />
  );
}
