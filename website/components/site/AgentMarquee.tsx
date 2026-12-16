import Link from "next/link";
import { AGENTS, AGENT_REACH, agentPath } from "@/lib/site";
import s from "./AgentMarquee.module.css";

const featured = AGENTS.filter((a, i) => a.logo && AGENTS.findIndex((b) => b.logo === a.logo) === i);

export function AgentMarquee() {
  return (
    <section className={s.strip} aria-label="Supported agents and clients">
      <div className={`wrap ${s.head}`}>
        <span className={`mono ${s.label}`}>Works with {AGENT_REACH} agents and clients</span>
        <Link className={`mono ${s.all}`} href="/agents">
          Browse all {AGENTS.length} setups <span aria-hidden="true">→</span>
        </Link>
      </div>
      <div className="wrap">
        <ul className={s.row} tabIndex={0} aria-label="Featured agents">
          {featured.map((agent) => (
            <li key={agent.name}>
              <Link className={s.item} href={agentPath(agent)} prefetch={false}>
                <span className={s.tile}>
                  <img className={s.logo} src={agent.logo} alt="" width={20} height={20} loading="lazy" decoding="async" />
                </span>
                <span className={s.name}>{agent.name}</span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
