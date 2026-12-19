import { homeMarkdown } from "@/lib/llms";

// Vercel replaces Vary on prerendered routes, and / answers with this page or HTML depending on Accept. So this one
// runs on every request. The npm version inside it is still cached for an hour.
export async function GET() {
  return new Response(await homeMarkdown(), {
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "cache-control": "public, max-age=0, must-revalidate",
      vary: "Accept",
    },
  });
}
