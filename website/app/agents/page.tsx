import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { GuideHeader } from "@/components/site/GuideHeader";
import { Agents } from "@/components/site/Agents";
import { Footer } from "@/components/site/Footer";
import { jsonLdScript } from "@/lib/jsonld";
import { AGENTS, SITE_URL, agentPath } from "@/lib/site";
import { pageMetadata } from "@/lib/seo";

export const revalidate = 3600;

export const metadata: Metadata = pageMetadata({
  path: "/agents",
  title: "Agent plugins and MCP setup guides",
  description: "Find a native integration, copy a connection command or configure AgentMemory over MCP or REST.",
});

export default function Page() {
  return (
    <>
      <Nav />
      <main id="top">
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript({
          "@context": "https://schema.org", "@type": "ItemList",
          itemListElement: AGENTS.map((agent, i) => ({
            "@type": "ListItem", position: i + 1, name: agent.name, url: SITE_URL + agentPath(agent),
          })),
        }) }} />
        <GuideHeader
          eyebrow="Integrations"
          illustration="agents"
          title="Connect your agent"
          lede={<>Choose from {AGENTS.length} setups. Copy the connection command, then check which clients can capture work automatically.</>}
        >
          <a href="/use-cases">Example sessions <span aria-hidden="true">→</span></a>
          <a href="/agents.json">JSON catalog <span aria-hidden="true">→</span></a>
        </GuideHeader>
        <Agents />
      </main>
      <Footer />
    </>
  );
}
