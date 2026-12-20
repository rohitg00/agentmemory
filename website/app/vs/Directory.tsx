"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { published } from "./published";
import { hasLocalRun } from "./scores";
import { AGENTMEMORY, CATEGORIES, COMPETITORS, ROWS, type RowKey } from "@/lib/compare";
import { FactLink } from "./FactLink";
import s from "./vs.module.css";

const filters = ["All", "With scores", ...CATEGORIES] as const;
const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

function evidence(slug: string) {
  const local = hasLocalRun(slug);
  const external = published.some((row) => row.slug === slug);
  if (local && external) return "Local + external";
  if (local) return "Local test";
  if (external) return "External test";
}

const tools = COMPETITORS.map((tool) => ({
  ...tool,
  evidence: evidence(tool.slug),
  terms: [tool.name, tool.slug, tool.focus, ...(tool.aliases ?? [])].map(normalize),
})).sort((a, b) => a.name.localeCompare(b.name, "en"));

const scored = tools.filter((tool) => tool.evidence).length;
const topicHash = (key: RowKey) => key === "retrieval" ? "#feature-retrieval" : "#" + key;

export function Directory() {
  const [filter, setFilter] = useState<typeof filters[number]>("All");
  const [query, setQuery] = useState("");
  const needle = normalize(query);
  const matches = tools.filter((tool) =>
    (filter === "All" || (filter === "With scores" ? tool.evidence : filter === tool.category)) &&
    tool.terms.some((term) => term.includes(needle))
  );
  const [topic, setTopic] = useState<RowKey>(ROWS[0].key);
  useEffect(() => {
    const sync = () => {
      const selected = ROWS.find(({ key }) => topicHash(key) === location.hash);
      if (selected) {
        setTopic(selected.key);
        const table = document.getElementById("features");
        const bounds = table?.getBoundingClientRect();
        if (table && bounds && (bounds.bottom <= 72 || bounds.top > window.innerHeight / 2)) {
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
      <div className={s.directoryHead}>
        <h2 id="feature-title">Compare features</h2>
        <label className={s.search}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <circle cx="7" cy="7" r="5" /><path d="m11 11 4 4" />
          </svg>
          <input type="search" aria-label="Search comparisons" placeholder="Find a tool or company" value={query}
            onChange={(event) => setQuery(event.target.value)} />
        </label>
      </div>
      <div className={s.filters} role="group" aria-label="Filter comparisons">
        {filters.map((item) => (
          <button type="button" key={item} aria-pressed={item === filter} onClick={() => setFilter(item)}>
            {item}{item === "All" ? " " + tools.length : item === "With scores" ? " " + scored : ""}
          </button>
        ))}
      </div>
      <div className={`${s.topics} ${s.switcher}`} role="group" aria-label="Compare by">
        {ROWS.map(({ key, label }) => (
          <a key={key} href={topicHash(key)} aria-current={topic === key ? "true" : undefined}>{label}</a>
        ))}
      </div>
      <div className={s.directory}>
        <div className={s.columns} aria-hidden="true"><span>Tool</span><span>Typical use</span><span>{label}</span></div>
        <span className="sr-only" role="status">{matches.length} comparisons for {label.toLowerCase()}</span>
        {[{ ...AGENTMEMORY, slug: "", evidence: undefined }, ...matches].map((tool) => {
          const other = Boolean(tool.slug);
          const href = other ? "/vs/" + tool.slug : "/how-it-works";
          return (
            <div className={s.entry} data-primary={!other || undefined} key={tool.name}>
              <h3><Link href={href}>
                {tool.name}
                {tool.evidence && <small>{tool.evidence}</small>}
                <span className="sr-only">{other ? " compared with agentmemory" : " explained"}</span>
                <span className={s.arrow} aria-hidden="true">→</span>
              </Link></h3>
              <p>{tool.focus}</p>
              <div><FactLink fact={tool.rows[topic]} label={tool.name + " " + label} /></div>
            </div>
          );
        })}
        {!matches.length && (
          <div className={s.empty}>
            No tools match those filters.
            <button type="button" onClick={() => { setFilter("All"); setQuery(""); }}>Show all comparisons</button>
          </div>
        )}
      </div>
    </section>
  );
}
