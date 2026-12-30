import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { GuideHeader } from "@/components/site/GuideHeader";
import { InfraTiles } from "@/components/site/InfraTiles";
import { UseCases } from "@/components/site/UseCases";
import { InTheWild } from "@/components/site/InTheWild";
import { Install } from "@/components/site/Install";
import { Footer } from "@/components/site/Footer";
import { pageMetadata } from "@/lib/seo";

export const revalidate = 3600;

export const metadata: Metadata = pageMetadata({
  path: "/use-cases",
  title: "Use cases",
  description: "Follow six example coding sessions, from sharing a fix between agents to tracing a decision back to a commit.",
});

export default function Page() {
  return (
    <>
      <Nav />
      <main id="top">
        <GuideHeader
          eyebrow="Use cases"
          illustration="relay"
          title="Take a fix from one agent to the next"
          lede="Switch agents, resume unfinished work or trace a decision back to its commit."
        >
          <a href="#search">Try search <span aria-hidden="true">↓</span></a>
          <a href="#wild">Feedback <span aria-hidden="true">↓</span></a>
          <a href="/agents">Setup guides <span aria-hidden="true">→</span></a>
        </GuideHeader>
        <UseCases />
        <InfraTiles />
        <InTheWild />
        <Install />
      </main>
      <Footer />
    </>
  );
}
