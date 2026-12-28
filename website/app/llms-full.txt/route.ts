import { llmsFullTxt } from "@/lib/llms";

export const dynamic = "force-static";
export const revalidate = 3600;

export async function GET() {
  return new Response(await llmsFullTxt(), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
