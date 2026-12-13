import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { GuideHeader } from "@/components/site/GuideHeader";
import { Agents } from "@/components/site/Agents";
import { Footer } from "@/components/site/Footer";
import { AGENTS } from "@/lib/site";
import { pageMetadata } from "@/lib/seo";

export const revalidate = 3600;

export const metadata: Metadata = pageMetadata({
  path: "/agents",
  title: "Supported agents",
  description: "Find a native integration, copy a connection command or configure AgentMemory over MCP or REST.",
});

export default function Page() {
  return (
    <>
      <Nav />
      <main id="top">
        <GuideHeader
          eyebrow="Integrations"
          title="Connect your agent"
          lede={<>Find setup instructions for {AGENTS.length} agents and clients. Native integrations can capture work automatically. With MCP or REST, your agent calls memory tools directly.</>}
        >
          <a href="/use-cases">Example sessions <span aria-hidden="true">→</span></a>
          <a href="/docs">Read the docs <span aria-hidden="true">→</span></a>
        </GuideHeader>
        <Agents />
      </main>
      <Footer />
    </>
  );
}
