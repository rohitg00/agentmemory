import { Nav } from "@/components/site/Nav";
import { NoScriptFilm } from "@/components/site/DemoFilm";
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
import { WebMcp } from "@/components/site/WebMcp";
import { publishedVersion } from "@/lib/meta";
import { SITE_DESCRIPTION } from "@/lib/seo";
import { homeJsonLd, jsonLdScript } from "@/lib/jsonld";

export const revalidate = 3600;

export default async function Page() {
  const version = await publishedVersion();
  return (
    <>
      <Nav />
      <main id="top">
        <Hero />
        <NoScriptFilm />
        <AgentMarquee />
        <Proof />
        <Featured />
        <Benchmarks />
        <MemoryWalkthrough />
        <LocalFirst />
        <Install />
        <Faq />
      </main>
      <Footer />
      <WebMcp />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdScript(homeJsonLd(version, SITE_DESCRIPTION)) }}
      />
    </>
  );
}
