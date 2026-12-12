import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { GuideHeader } from "@/components/site/GuideHeader";
import { Agents } from "@/components/site/Agents";
import { Install } from "@/components/site/Install";
import { Footer } from "@/components/site/Footer";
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
          lede={<>Start the <a href="#install">local server</a>, then find your agent below. For automatic capture, install its plugin or add <code>--with-hooks</code> where supported.</>}
        >
          <a href="/use-cases">Example sessions <span aria-hidden="true">→</span></a>
          <a href="/docs">Read the docs <span aria-hidden="true">→</span></a>
        </GuideHeader>
        <Agents />
        <Install />
      </main>
      <Footer />
    </>
  );
}
