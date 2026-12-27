import { notFound } from "next/navigation";
import { Footer } from "@/components/site/Footer";
import { Nav } from "@/components/site/Nav";
import { Setup } from "@/components/site/Agents";
import s from "@/components/site/Agents.module.css";
import { AGENTS, SITE_URL, agentId, agentPath } from "@/lib/site";
import { jsonLdScript } from "@/lib/jsonld";
import { pageMetadata } from "@/lib/seo";

type Props = { params: Promise<{ slug: string }> };

export function generateStaticParams() {
  return AGENTS.map((a) => ({ slug: agentId(a) }));
}

async function getAgent({ params }: Props) {
  const { slug } = await params;
  return AGENTS.find((agent) => agentId(agent) === slug) ?? notFound();
}

export async function generateMetadata(props: Props) {
  const agent = await getAgent(props);
  const path = agentPath(agent);
  const meta = pageMetadata({
    title: `Persistent memory for ${agent.name}`, path, eyebrow: "Agent setup",
    description: `Connect ${agent.name} to AgentMemory. ${agent.detail}`,
  });
  return { ...meta, alternates: { canonical: path, types: { "text/markdown": path + ".md" } } };
}

export default async function Page(props: Props) {
  const agent = await getAgent(props);
  const path = agentPath(agent);
  const article = {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: `AgentMemory for ${agent.name}`,
    description: agent.detail,
    url: SITE_URL + path,
    about: { "@type": "SoftwareApplication", "@id": SITE_URL + "/#software", name: "AgentMemory" },
    isPartOf: { "@type": "CollectionPage", url: SITE_URL + "/agents" },
  };
  return (
    <>
      <Nav />
      <main id="top" className={`wrap ${s.standalone}`}>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(article) }} />
        <nav aria-label="Setup guides">
          <a href="/agents">← All agents</a>
          <a href={path + ".md"}>Markdown ↗</a>
        </nav>
        <Setup agent={agent} standalone />
      </main>
      <Footer />
    </>
  );
}
