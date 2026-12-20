import Link from "next/link";
import { AGENTS, AGENT_REACH, agentPath } from "@/lib/site";
import s from "./AgentMarquee.module.css";

const featured = AGENTS.filter((a, i) => a.logo && AGENTS.findIndex((b) => b.logo === a.logo) === i);

export function AgentMarquee() {
  return (
    <section className={s.strip} aria-label="Supported agents and clients">
      <div className={`wrap ${s.head}`}>
        <span className={`mono ${s.label}`}>One memory for {AGENT_REACH} agents and clients</span>
        <Link className={`mono ${s.all}`} href="/agents">
          Browse all {AGENTS.length} setups <span aria-hidden="true">→</span>
        </Link>
      </div>
      <div className="wrap">
        <div className={s.rail}>
          {[false, true].map((copy) => (
            <ul key={String(copy)} className={s.row} tabIndex={copy ? undefined : 0}
              aria-hidden={copy} aria-label={copy ? undefined : "Featured agents"}>
              {featured.map((agent) => (
                <li key={agent.name}>
                  <Link className={s.item} href={agentPath(agent)} prefetch={false} tabIndex={copy ? -1 : undefined}>
                    <span className={s.tile}>
                      <img className={s.logo} src={agent.logo} alt="" width={20} height={20} loading="lazy" decoding="async" />
                    </span>
                    <span className={s.name}>{agent.name}</span>
                  </Link>
                </li>
              ))}
            </ul>
          ))}
        </div>
      </div>
    </section>
  );
}
