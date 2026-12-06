import type { Metadata } from "next";
import { TrustPageView } from "@/components/site/TrustPageView";
import { ABOUT } from "@/lib/trust-pages";
import { openGraph } from "@/lib/seo";

export const metadata: Metadata = {
  title: "About",
  description: ABOUT.description,
  alternates: { canonical: ABOUT.path },
  openGraph: openGraph(ABOUT.path),
};

export default function AboutPage() {
  return <TrustPageView page={ABOUT} eyebrow="About" />;
}
