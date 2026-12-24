import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { GuideHeader } from "@/components/site/GuideHeader";
import { CircuitBoard } from "@/components/site/CircuitBoard";
import { MemoryFlow } from "@/components/site/MemoryFlow";
import { Layers } from "@/components/site/Layers";
import { Runtime } from "@/components/site/Runtime";
import { ContextFunnel } from "@/components/site/ContextFunnel";
import { Research } from "@/components/site/Research";
import { Scale } from "@/components/site/Scale";
import { Install } from "@/components/site/Install";
import { Footer } from "@/components/site/Footer";
import { pageMetadata } from "@/lib/seo";

export const revalidate = 3600;

export const metadata: Metadata = pageMetadata({
  path: "/how-it-works",
  title: "How it works",
  description: "See what runs locally, how AgentMemory selects context for a new session and how it reads large memory stores.",
});

export default function Page() {
  return (
    <>
      <Nav />
      <main id="top">
        <GuideHeader
          eyebrow="How it works"
          figure={<MemoryFlow><CircuitBoard /></MemoryFlow>}
          title="How memory reaches your next session"
          lede="Follow a tool call from capture to storage, then see how AgentMemory picks which details to return when space is tight."
        >
          <a href="#value">Recall <span aria-hidden="true">↓</span></a>
          <a href="#performance">Performance <span aria-hidden="true">↓</span></a>
          <a href="#research">Research <span aria-hidden="true">↓</span></a>
        </GuideHeader>
        <Runtime />
        <Layers />
        <ContextFunnel />
        <Scale />
        <Research />
        <Install />
      </main>
      <Footer />
    </>
  );
}
