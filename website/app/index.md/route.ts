import { homeMarkdown } from "@/lib/llms";

export const dynamic = "force-static";
export const revalidate = 3600;

export async function GET() {
  return new Response(await homeMarkdown(), {
    headers: { "content-type": "text/markdown; charset=utf-8" },
  });
}
