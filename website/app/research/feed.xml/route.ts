import { researchFeed } from "@/lib/research";

export const dynamic = "force-static";

export function GET() {
  return new Response(researchFeed(), {
    headers: { "content-type": "application/rss+xml; charset=utf-8" },
  });
}
