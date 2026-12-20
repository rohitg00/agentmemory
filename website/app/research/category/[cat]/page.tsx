import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ResearchListPage } from "@/components/site/ResearchList";
import { POSTS, categoryPath, getCategory, pageCount, parsePage, usedCategories } from "@/lib/research";
import { pageMetadata } from "@/lib/seo";

export function generateStaticParams() {
  return usedCategories().map((c) => ({ cat: c.slug }));
}

export const dynamicParams = false;

export async function generateMetadata({ params }: { params: Promise<{ cat: string }> }): Promise<Metadata> {
  const category = getCategory((await params).cat);
  if (!category) return {};
  return pageMetadata({
    path: categoryPath(category.slug),
    title: category.slug === "benchmarks" ? "Benchmark reports" : `${category.label} articles`,
    description: `Read AgentMemory articles on ${category.label.toLowerCase()} for persistent AI memory.`,
  });
}

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ cat: string }>;
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  const category = getCategory((await params).cat);
  if (!category) notFound();
  const posts = POSTS.filter((p) => p.categories.includes(category.slug));
  const page = parsePage((await searchParams).page, pageCount(posts));
  if (page === null) notFound();
  return <ResearchListPage title={category.label} posts={posts} page={page} basePath={categoryPath(category.slug)} active={category.slug} />;
}
