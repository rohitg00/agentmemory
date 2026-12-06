import type { Metadata } from "next";
import { TrustPageView } from "@/components/site/TrustPageView";
import { CONTACT } from "@/lib/trust-pages";
import { openGraph } from "@/lib/seo";

export const metadata: Metadata = {
  title: "Contact",
  description: CONTACT.description,
  alternates: { canonical: CONTACT.path },
  openGraph: openGraph(CONTACT.path),
};

export default function ContactPage() {
  return <TrustPageView page={CONTACT} eyebrow="Contact" />;
}
