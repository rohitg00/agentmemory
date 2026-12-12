"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AGENTMEMORY, COMPETITORS, ROWS, type RowKey } from "@/lib/compare";
import { FactLink } from "./FactLink";
import s from "./vs.module.css";

export function Directory() {
  const [topic, setTopic] = useState<RowKey>(ROWS[0].key);
  useEffect(() => {
    const sync = () => {
      const selected = ROWS.find(({ key }) => key === location.hash.slice(1));
      if (selected) {
        setTopic(selected.key);
        const table = document.getElementById("features");
        if (table && (table.getBoundingClientRect().top < 0 || table.getBoundingClientRect().top > window.innerHeight / 2)) {
          table.scrollIntoView();
        }
      }
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  const label = ROWS.find((row) => row.key === topic)!.label;
  return (
    <section className={`wrap ${s.features}`} id="features" aria-labelledby="feature-title">
      <h2 id="feature-title">Compare features</h2>
      <div className={`${s.topics} ${s.switcher}`} role="group" aria-label="Compare by">
        {ROWS.map(({ key, label }) => (
          <a key={key} href={"#" + key} aria-current={topic === key ? "true" : undefined}>{label}</a>
        ))}
      </div>
      <div className={s.directory}>
        <div className={s.columns} aria-hidden="true"><span>Tool</span><span>Typical use</span><span>{label}</span></div>
        <span className="sr-only" aria-live="polite">Comparing {label.toLowerCase()}</span>
        {[AGENTMEMORY, ...COMPETITORS].map((tool) => {
          const other = "slug" in tool;
          const href = other ? "/vs/" + tool.slug : "/how-it-works";
          return (
            <div className={s.entry} data-primary={!other || undefined} key={tool.name}>
              <h3><Link href={href}>
                {tool.name}
                <span className="sr-only">{other ? " compared with agentmemory" : " explained"}</span>
                <span className={s.arrow} aria-hidden="true">→</span>
              </Link></h3>
              <p>{tool.focus}</p>
              <div><FactLink fact={tool.rows[topic]} label={tool.name + " " + label} /></div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
