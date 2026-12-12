import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ResearchPost } from "@/components/site/ResearchPost";
import { POSTS, categoryLabel, getPost, postAuthor, postPath } from "@/lib/research";
import { blogPostingJsonLd, jsonLdScript } from "@/lib/jsonld";
import { pageMetadata } from "@/lib/seo";

export function generateStaticParams() {
  return POSTS.map((p) => ({ slug: p.slug }));
}

export const dynamicParams = false;

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const post = getPost((await params).slug);
  if (!post) return {};
  return pageMetadata({
    path: postPath(post),
    title: post.title,
    description: post.dek,
    eyebrow: `Research · ${categoryLabel(post.categories[0])}`,
    canonical: post.canonicalUrl,
    article: { publishedTime: post.date, authors: [postAuthor(post).url], tags: post.tags },
  });
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const post = getPost((await params).slug);
  if (!post) notFound();
  return <ResearchPost post={post} jsonLd={jsonLdScript(blogPostingJsonLd(post))} />;
}
