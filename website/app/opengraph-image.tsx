import { OG_SIZE } from "@/lib/og-card";
import { renderSiteCard } from "@/lib/og-site";
import { HOME_CARD, HOME_CARD_ALT } from "@/lib/seo";

export const alt = HOME_CARD_ALT;
export const size = OG_SIZE;
export const contentType = "image/png";

export default function Image() {
  return renderSiteCard(HOME_CARD);
}
