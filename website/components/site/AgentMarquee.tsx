"use client";

import Link from "next/link";
import { useState } from "react";
import { AGENTS, AGENT_REACH } from "@/lib/site";
import s from "./AgentMarquee.module.css";

const featured = AGENTS.filter((a, i) => a.logo && AGENTS.findIndex((b) => b.logo === a.logo) === i);

function Row({ hidden }: { hidden?: boolean }) {
  return (
    <ul className={s.row} aria-hidden={hidden || undefined}>
      {featured.map((agent) => (
        <li key={agent.name} className={s.item}>
          <span className={s.tile}>
            <img className={s.logo} src={agent.logo} alt="" width={20} height={20} loading="lazy" decoding="async" />
          </span>
          <span className={s.name}>{agent.name}</span>
        </li>
      ))}
    </ul>
  );
}

export function AgentMarquee() {
  const [held, setHeld] = useState(false);
  return (
    <section className={s.strip} aria-label="Supported agents and clients">
      <div className={`wrap ${s.head}`}>
        <span className={`mono ${s.label}`}>One memory for {AGENT_REACH} agents and clients</span>
        <Link className={`mono ${s.all}`} href="/agents">
          Browse all {AGENTS.length} setups
        </Link>
      </div>
      <div
        className={s.viewport}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          setHeld(true);
        }}
        onLostPointerCapture={() => setHeld(false)}
      >
        <div className={s.track} data-held={held || undefined} style={{ ["--count" as string]: featured.length }}>
          <Row />
          <Row hidden />
        </div>
      </div>
    </section>
  );
}
