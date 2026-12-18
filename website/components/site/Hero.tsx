import Link from "next/link";
import { AGENT_INSTALL_PROMPT, INSTALL_CMD, SKILLS_CMD } from "@/lib/site";
import { firsts, total } from "@/lib/retrieval";
import { CopyButton } from "./client";
import { ShellCommand } from "./ShellCommand";
import { DemoFilm } from "./DemoFilm";
import { Handoff } from "./Handoff";
import { Horizon } from "./Horizon";
import s from "./Hero.module.css";

export function Hero() {
  return (
    <section className={s.hero}>
      <div className={s.copy}>
        <div className={s.highlights}>
          <Link className={s.release} href="#benchmarks">
            <svg width="17" height="16" viewBox="0 0 17 16" fill="currentColor" aria-hidden="true">
              <path d="M0 8h4v7H0zm6-7h5v14H6zm7 4h4v10h-4z" />
            </svg>
            <span>First in {firsts}/{total} local retrieval tests</span>
            <span aria-hidden="true">↓</span>
          </Link>
          <DemoFilm />
        </div>
        <h1>
          <span>Persistent memory <br />across your agents<span>.</span></span>
          <span aria-hidden="true">Switch agents<span>.</span> <br />Keep your context<span>.</span></span>
        </h1>
        <p className={s.lede}>
          Save a fix in Claude Code. A month later, Codex can find the file, the test and the reason for the change. Your project history stays local by default.
        </p>
        <div className={s.commands} role="group" aria-label="Install AgentMemory and add optional skills">
          <ShellCommand command={INSTALL_CMD} label="Copy install command" className={s.cmd} />
          <ShellCommand command={SKILLS_CMD} label="Copy skills command" className={s.cmd} />
        </div>
        <div className={s.more}>
          <Link href="/security">No API key required</Link>
          <CopyButton
            text={AGENT_INSTALL_PROMPT}
            label="Copy a setup prompt for your coding agent"
            className={s.prompt}
            labels={{ idle: "Copy setup prompt", done: "Prompt copied" }}
          />
          <Link href="/vs">Compare tools <span aria-hidden="true">→</span></Link>
        </div>
      </div>
      <div className={s.visual}>
        <Horizon className={s.art} />
        <Handoff />
      </div>
      <label className={s.motion} title="Pause headline and scrolling lists">
        <input type="checkbox" id="pause-motion" className="sr-only" aria-label="Pause headline and scrolling lists" />
        <svg viewBox="0 0 12 12" width="12" height="12" fill="currentColor" aria-hidden="true">
          <path d="M2 1h3v10H2zM7 1h3v10H7z" /><path d="M2 1l9 5-9 5Z" />
        </svg>
      </label>
    </section>
  );
}
