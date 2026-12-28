import { POSTS, researchRecord } from "@/lib/research";

export const dynamic = "force-static";

export function GET() {
  return Response.json({ articles: POSTS.map(researchRecord) });
}
