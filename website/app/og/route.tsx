import { OG_CACHE_CONTROL } from "@/lib/og-card";
import { renderSiteCard } from "@/lib/og-site";

export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  return renderSiteCard(
    { eyebrow: params.get("eyebrow") ?? "", title: params.get("title") ?? "" },
    { "cache-control": OG_CACHE_CONTROL },
  );
}
