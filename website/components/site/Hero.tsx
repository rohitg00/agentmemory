import Link from "next/link";
import { AGENT_INSTALL_PROMPT, INSTALL_CMD, REPO_URL, SKILLS_CMD, src } from "@/lib/site";
import { getLiveProjectMeta } from "@/lib/meta";
import { CopyButton } from "./client";
import { ShellCommand } from "./ShellCommand";
import { Handoff } from "./Handoff";
import { AGENT_GLYPHS } from "./hero-agents";
import { Horizon } from "./Horizon";
import s from "./Hero.module.css";

export async function Hero() {
  const meta = await getLiveProjectMeta();
  return (
    <section className={s.hero}>
      <div className={`wrap ${s.grid}`}>
        <div className={s.copy}>
          <a className={s.release} href={src.releases} target="_blank" rel="noreferrer">
            <span className="mono">v{meta.version}</span>
            <span>Open source · Apache 2.0</span>
          </a>
          <h1>persistent memory <br />across your agents<span>.</span></h1>
          <p className={s.lede}>
            Start in Claude Code. Continue in Codex. Review the change in Grok Build. Your project decisions and fixes stay on your machine, ready for the next agent.
          </p>
          <div className={s.install}>
            <div className={s.commands} role="group" aria-label="Install AgentMemory and add optional skills">
              <ShellCommand command={INSTALL_CMD} label="Copy install command" className={s.cmd} />
              <ShellCommand command={SKILLS_CMD} label="Copy skills command" className={s.cmd} />
            </div>
            <div className={s.row}>
              <CopyButton
                text={AGENT_INSTALL_PROMPT}
                label="Copy a setup prompt for your coding agent"
                className={s.promptBtn}
                labels={{ idle: "Copy setup prompt", done: "Prompt copied" }}
              >
                <span className={s.glyphs} aria-hidden="true">
                  {AGENT_GLYPHS.map((g) => (
                    <svg key={g.name} className={s.glyph} viewBox="0 0 24 24">
                      <path d={g.d} />
                    </svg>
                  ))}
                </span>
              </CopyButton>
              <Link href="/vs" className={s.bench}>
                <svg width="17" height="17" viewBox="0 0 18 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                  <path d="M3 15V9m6 6V3m6 12V6"/>
                </svg>
                Compare tools
              </Link>
            </div>
          </div>
          <div className={s.more}>
            <a href="/docs">Read the docs <span aria-hidden="true">→</span></a>
            <a href={REPO_URL + "#mcp-server"}>{meta.mcpTools} MCP tools</a>
            <Link href="/security">No API key required</Link>
          </div>
        </div>
        <div className={s.visual}>
          <Horizon className={s.art} />
          <Handoff />
        </div>
      </div>
    </section>
  );
}
