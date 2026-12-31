import { CLI_BIN, CONTACT_URL, MAINTAINER, NPM_PACKAGE, NPM_URL, REPO_URL, SITE_ICON, SITE_URL } from "./site";
import { POSTS, RESEARCH_DESCRIPTION, categoryLabel, postAuthor, postUrl, type Post } from "./research";

export const KEYWORDS = [
  "agentmemory",
  "agent memory",
  "persistent memory for AI coding agents",
  "AI coding agent memory",
  "MCP memory server",
  "AI agent memory benchmarks",
  "multi-hop retrieval",
  "HotpotQA evidence coverage",
  "LoCoMo conversation recall",
  "Claude Code memory",
  "Codex CLI memory",
  "Grok Build memory",
  "Antigravity CLI memory",
  "local-first memory",
  "long-term memory for LLM agents",
];

const ORG_ID = `${SITE_URL}/#organization`;
const APP_ID = `${SITE_URL}/#software`;

export function homeJsonLd(version: string, description: string) {
  const sameAs = [REPO_URL, NPM_URL];
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": ORG_ID,
        name: "agentmemory",
        url: SITE_URL,
        logo: `${SITE_URL}${SITE_ICON}`,
        sameAs,
        contactPoint: {
          "@type": "ContactPoint",
          contactType: "customer support",
          url: CONTACT_URL,
        },
      },
      {
        "@type": "WebSite",
        "@id": `${SITE_URL}/#website`,
        name: "agentmemory",
        url: SITE_URL,
        inLanguage: "en",
        publisher: { "@id": ORG_ID },
      },
      {
        "@type": "SoftwareApplication",
        "@id": APP_ID,
        name: "agentmemory",
        alternateName: ["AgentMemory", NPM_PACKAGE],
        description,
        url: SITE_URL,
        applicationCategory: "DeveloperApplication",
        applicationSubCategory: "MCP memory server for AI coding agents",
        operatingSystem: "macOS, Linux, Windows",
        softwareVersion: version,
        softwareRequirements: "Node.js 20 or newer",
        installUrl: NPM_URL,
        downloadUrl: NPM_URL,
        license: "https://www.apache.org/licenses/LICENSE-2.0",
        isAccessibleForFree: true,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        keywords: KEYWORDS.join(", "),
        sameAs,
        author: { "@type": "Person", name: MAINTAINER.name, url: MAINTAINER.url },
        publisher: { "@id": ORG_ID },
        potentialAction: {
          "@type": "InstallAction",
          name: `Run the ${CLI_BIN} CLI`,
          description: `npx -y ${NPM_PACKAGE}@latest`,
          target: NPM_URL,
        },
      },
      {
        "@type": "SoftwareSourceCode",
        "@id": `${SITE_URL}/#source`,
        name: "agentmemory",
        codeRepository: REPO_URL,
        programmingLanguage: "TypeScript",
        runtimePlatform: "Node.js",
        license: "https://www.apache.org/licenses/LICENSE-2.0",
        targetProduct: { "@id": APP_ID },
      },
    ],
  };
}

function blogPosting(post: Post) {
  const author = postAuthor(post);
  const url = post.canonicalUrl ?? postUrl(post);
  return {
    "@type": "BlogPosting",
    "@id": `${postUrl(post)}#article`,
    headline: post.title,
    description: post.dek,
    datePublished: post.date,
    articleSection: post.categories.map(categoryLabel),
    isPartOf: { "@id": `${SITE_URL}/research#blog` },
    isAccessibleForFree: true,
    encoding: { "@type": "MediaObject", encodingFormat: "text/markdown", contentUrl: postUrl(post) + ".md" },
    citation: post.references.map(r => new URL(r.href, SITE_URL).href),
    url,
    mainEntityOfPage: url,
    inLanguage: "en",
    keywords: post.tags.join(", "),
    author: { "@type": "Person", name: author.name, url: author.url },
    publisher: { "@type": "Organization", "@id": ORG_ID, name: "agentmemory", url: SITE_URL },
    ...(post.basedOn ? { isBasedOn: post.basedOn.map((s) => s.href) } : {}),
  };
}

export function blogPostingJsonLd(post: Post) {
  return { "@context": "https://schema.org", ...blogPosting(post) };
}

export function blogJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "Blog",
    "@id": `${SITE_URL}/research#blog`,
    name: "agentmemory research",
    description: RESEARCH_DESCRIPTION,
    url: `${SITE_URL}/research`,
    inLanguage: "en",
    publisher: { "@type": "Organization", "@id": ORG_ID, name: "agentmemory", url: SITE_URL },
    blogPost: POSTS.map(blogPosting),
  };
}

export function jsonLdScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}
