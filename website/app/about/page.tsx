import type { Metadata } from "next";
import { TrustPageView } from "@/components/site/TrustPageView";
import { ABOUT } from "@/lib/trust-pages";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  path: ABOUT.path,
  title: "About",
  description: ABOUT.description,
});

export default function AboutPage() {
  return <TrustPageView page={ABOUT} eyebrow="About" />;
}
