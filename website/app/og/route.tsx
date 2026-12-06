import { getProjectMeta } from "@/lib/meta";
import { OG_CACHE_CONTROL, renderOgCard } from "@/lib/og-card";

export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  return renderOgCard(
    {
      eyebrow: params.get("eyebrow") ?? "",
      title: params.get("title") ?? "",
      description: params.get("description") ?? "",
      footer: "agent-memory.dev",
      version: getProjectMeta().version,
    },
    { "cache-control": OG_CACHE_CONTROL },
  );
}
