import { getProjectMeta } from "@/lib/meta";
import { OG_CACHE_CONTROL, OG_LIMITS, cleanText, renderOgCard } from "@/lib/og-card";

export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const section = cleanText(params.get("section"), OG_LIMITS.eyebrow - 7);
  return renderOgCard(
    {
      eyebrow: section ? `Docs · ${section}` : "Docs",
      title: params.get("title") ?? "",
      description: params.get("description") ?? "",
      footer: "agent-memory.dev/docs",
      version: getProjectMeta().version,
    },
    { "cache-control": OG_CACHE_CONTROL },
  );
}
