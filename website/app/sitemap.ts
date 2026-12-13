import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";
import { getProjectMeta } from "@/lib/meta";
import { PAGES } from "@/lib/routes";

export default function sitemap(): MetadataRoute.Sitemap {
  const lastModified = new Date(getProjectMeta().generatedAt);
  return PAGES.map((p) => ({
    url: `${SITE_URL}${p.path === "/" ? "" : p.path}`,
    lastModified,
    changeFrequency: p.changeFrequency,
    priority: p.priority,
  }));
}
