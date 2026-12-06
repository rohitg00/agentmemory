import type { Metadata } from "next";
import { TrustPageView } from "@/components/site/TrustPageView";
import { CONTACT } from "@/lib/trust-pages";
import { pageMetadata } from "@/lib/seo";

export const metadata: Metadata = pageMetadata({
  path: CONTACT.path,
  title: "Contact",
  description: CONTACT.description,
});

export default function ContactPage() {
  return <TrustPageView page={CONTACT} eyebrow="Contact" />;
}
