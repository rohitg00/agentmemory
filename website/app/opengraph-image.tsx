import { SITE_TITLE } from "@/lib/seo";
import { OG_SIZE, renderOgCard } from "@/lib/og-card";

export const alt = SITE_TITLE;
export const size = OG_SIZE;
export const contentType = "image/png";

export default function Image() {
  return renderOgCard({
    eyebrow: "Persistent memory for AI coding agents",
    title: "First in local retrieval on HotpotQA and LoCoMo.",
    description: "We compared archived peer runs at three cutoffs on each dataset.",
    footer: "agent-memory.dev",
  });
}
