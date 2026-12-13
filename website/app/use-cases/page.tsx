import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { GuideHeader } from "@/components/site/GuideHeader";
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
          title="Memory at work"
          lede="Follow a login fix from Claude Code to Grok Build or Codex. Switch examples to see how a new session picks up a task, a project rule or a past decision."
        >
          <a href="#wild">User feedback <span aria-hidden="true">↓</span></a>
          <a href="/agents">Connect your agent <span aria-hidden="true">→</span></a>
        </GuideHeader>
        <UseCases />
        <InTheWild />
        <Install />
      </main>
      <Footer />
    </>
  );
}
