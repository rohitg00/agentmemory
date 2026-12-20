import Link from "next/link";
import { AGENTS, agentPath, DOCS_URL, NPM_URL, REPO_URL, SITE_URL } from "@/lib/site";
import { publishedVersion } from "@/lib/meta";
import { OFFICIAL_CHANNELS } from "@/lib/trust-pages";
import { Logo } from "./Logo";
import { ChatGptLogo, ClaudeLogo, GeminiLogo, PerplexityLogo } from "./AiLogos";
import { CopyAndOpenLink } from "./client";
import s from "./Footer.module.css";

const ASK = `Read ${SITE_URL}/llms-full.txt and explain what agentmemory does, how it stores memory locally, and how to install it for my coding agent.`;

const ASK_LINKS = [
  { name: "ChatGPT", Icon: ChatGptLogo, href: `https://chatgpt.com/?q=${encodeURIComponent(ASK)}` },
  { name: "Claude", Icon: ClaudeLogo, href: `https://claude.ai/new?q=${encodeURIComponent(ASK)}` },
  { name: "Perplexity", Icon: PerplexityLogo, href: `https://www.perplexity.ai/search?q=${encodeURIComponent(ASK)}` },
];

const GEMINI_URL = "https://gemini.google.com/app";

const COLUMNS = [
  {
    head: "Product",
    links: [
      { label: "Use cases", href: "/use-cases" },
      { label: "How it works", href: "/how-it-works" },
      { label: "Benchmarks", href: "/benchmarks" },
      { label: "Research", href: "/research" },
      { label: "Compare", href: "/vs" },
      { label: "Install", href: "/#install" },
    ],
  },
  {
    head: "Trust",
    links: [
      { label: "Security", href: "/security" },
      { label: "Privacy", href: "/privacy" },
      { label: "About", href: "/about" },
      { label: "License, Apache-2.0", href: `${REPO_URL}/blob/main/LICENSE` },
      { label: "Report a vulnerability", href: `${REPO_URL}/security/advisories/new` },
    ],
  },
  {
    head: "Developers",
    links: [
      { label: "Docs", href: DOCS_URL },
      { label: "GitHub", href: REPO_URL },
      { label: "npm", href: NPM_URL },
      { label: "Issues", href: `${REPO_URL}/issues` },
    ],
  },
  {
    head: "Integrations",
    links: [
      ...AGENTS.filter((a) => a.plugin || a.connect === "claude-code" || a.connect === "codex")
        .map((a) => ({ label: a.name, href: agentPath(a) })),
      { label: `All ${AGENTS.length} setups`, href: "/agents" },
    ],
  },
  {
    head: "For agents",
    links: [
      { label: "llms.txt", href: "/llms.txt" },
      { label: "llms-full.txt", href: "/llms-full.txt" },
      { label: "OpenAPI", href: "/openapi.json" },
      { label: "Setup catalog", href: "/agents.json" },
      { label: "Install runbook", href: `${REPO_URL}/blob/main/INSTALL_FOR_AGENTS.md` },
    ],
  },
];

function isExternal(href: string) {
  return href.startsWith("http");
}

export async function Footer() {
  const version = await publishedVersion();
  return (
    <footer className={s.footer}>
      <div id="official-channels" className={s.channels}>
        <div className={`wrap ${s.notice}`}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
            <circle cx="12" cy="12" r="9.5" />
            <ellipse cx="12" cy="12" rx="4" ry="9.5" />
            <path d="M2.5 12h19" />
          </svg>
          <p>{OFFICIAL_CHANNELS}</p>
          <Link href="/contact">Contact maintainers <span aria-hidden="true">→</span></Link>
        </div>
      </div>
      <div className={`wrap ${s.ask}`}>
        <div>
          <span className="eyebrow">Ask an AI about agentmemory</span>
          <p className={s.askText}>Open a setup prompt with a link to the docs.</p>
        </div>
        <div className={s.askLinks}>
          {ASK_LINKS.map(({ name, Icon, href }) => (
            <a key={name} className="btn btn-ghost" href={href} target="_blank" rel="noreferrer">
              <Icon />
              {name}
            </a>
          ))}
          <CopyAndOpenLink
            text={ASK}
            href={GEMINI_URL}
            className="btn btn-ghost"
            noteClassName={s.askNote}
            note="Prompt copied. Paste it into Gemini."
          >
            <GeminiLogo />
            Gemini
          </CopyAndOpenLink>
        </div>
      </div>
      <div className={`wrap ${s.grid}`}>
        <div className={s.brand}>
          <Link href="/" className={s.logo}>
            <Logo size={28} />
            <span>agentmemory</span>
          </Link>
          <p>Persistent memory across agents, stored on your machine by default.</p>
          <svg viewBox="0 0 160 72" fill="none" aria-hidden="true">
            <defs>
              <pattern id="camp-dots" width="3" height="3" patternUnits="userSpaceOnUse">
                <path d="M0 0h1v1H0zm1.5 1.5h1v1h-1z" fill="currentColor" />
              </pattern>
              <path id="pine" d="M0 0v-8l-7 1 5-8-4 1 5-8h-3l5-13 5 13H3l5 8-4-1 5 8-7-1v8Z" />
            </defs>
            <circle cx="115" cy="31" r="22" fill="var(--accent)" />
            <path d="M1 62l41-38 24 18 23-11 23 21 37-16 10 26Z" fill="var(--surface)" />
            <path d="M1 62l41-38 24 18 23-11 23 21 37-16 10 26Z" fill="url(#camp-dots)" />
            <g fill="currentColor">
              <use href="#pine" x="147" y="62" /><use href="#pine" x="129" y="62" />
              <use href="#pine" transform="translate(14 62) scale(1.25)" />
              <use href="#pine" transform="translate(28 62) scale(.65)" />
              <path d="M0 61h160v2H0zm51 1V50l13-14h22l14 14v12Z" />
            </g>
            <path d="M59 51h8v11h-8zm16 1h5v5h-5zm9 0h5v5h-5z" fill="var(--accent)" />
            <path d="M46 52l18-19 15 16h25L87 33H64" stroke="var(--surface)" strokeWidth="1.6" fill="currentColor" />
            <path d="M77 29q-7-4 0-9t0-9M82 29q-4-3 2-7t0-9" stroke="currentColor" strokeDasharray="2 2" />
          </svg>
        </div>
        {COLUMNS.map((c) => (
          <nav key={c.head} className={s.col} aria-label={c.head}>
            <span className="mono">{c.head}</span>
            {c.links.map((l) =>
              isExternal(l.href) ? (
                <a key={l.label} href={l.href} target="_blank" rel="noreferrer">
                  {l.label}
                </a>
              ) : (
                <Link key={l.label} href={l.href}>
                  {l.label}
                </Link>
              ),
            )}
          </nav>
        ))}
      </div>
      <div className={`wrap ${s.end}`}>
        <Link href="/changelog"><i aria-hidden="true" /><span>Changelog · </span>v{version}</Link>
        <span>Apache-2.0</span>
        <a href="#page-start">Back to top <span aria-hidden="true">↑</span></a>
      </div>
    </footer>
  );
}
