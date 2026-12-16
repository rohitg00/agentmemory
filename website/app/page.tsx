import { Nav } from "@/components/site/Nav";
import { Hero } from "@/components/site/Hero";
import { AgentMarquee } from "@/components/site/AgentMarquee";
import { Proof } from "@/components/site/Proof";
import { Featured } from "@/components/site/InTheWild";
import { MemoryWalkthrough } from "@/components/site/MemoryWalkthrough";
import { Benchmarks } from "@/components/site/Benchmarks";
import { LocalFirst } from "@/components/site/LocalFirst";
import { Faq } from "@/components/site/Faq";
import { Install } from "@/components/site/Install";
import { Footer } from "@/components/site/Footer";
import { getProjectMeta } from "@/lib/meta";
import { SITE_DESCRIPTION } from "@/lib/seo";
import { homeJsonLd, jsonLdScript } from "@/lib/jsonld";

export const revalidate = 3600;

export default function Page() {
  return (
    <>
      <Nav />
      <main id="top">
        <Hero />
        <AgentMarquee />
        <Benchmarks />
        <MemoryWalkthrough />
        <LocalFirst />
        <Install />
        <Faq />
        <Proof />
        <Featured />
      </main>
      <Footer />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdScript(homeJsonLd(getProjectMeta().version, SITE_DESCRIPTION)) }}
      />
    </>
  );
}
