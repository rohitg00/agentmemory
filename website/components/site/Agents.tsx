"use client";

import { useState } from "react";
import { AGENTS, type Agent } from "@/lib/site";
import { LOGO_OVERRIDES, MCP_JSON } from "@/lib/rest";
import { CopyButton } from "./client";
import s from "./Agents.module.css";

const filters = [
  { id: "all", label: "All" },
  { id: "plugin", label: "Native" },
  { id: "mcp", label: "MCP" },
  { id: "rest", label: "REST" },
] as const;

function Setup({ agent }: { agent: Agent }) {
  if (agent.connect) {
    const command = "agentmemory connect " + agent.connect;
    return (
      <CopyButton text={command} label={`Copy ${command}`} className={s.command}>
        <code>{command}</code>
      </CopyButton>
    );
  }

  if (agent.support === "rest") {
    return <a className={s.manual} href="/openapi.json">View REST specification <span aria-hidden="true">→</span></a>;
  }

  return (
    <CopyButton
      text={MCP_JSON}
      label={`Copy MCP configuration for ${agent.name}`}
      labels={{ idle: "Copy MCP configuration", done: "Configuration copied" }}
      className={s.manual}
    />
  );
}

export function Agents() {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | Agent["support"]>("all");
  const term = query.trim().toLowerCase();
  const results = AGENTS.filter((a) =>
    (filter === "all" || a.support === filter || (filter === "mcp" && /\bMCP\b/.test(a.detail))) &&
    [a.name, a.connect, a.detail].some((value) => value?.toLowerCase().includes(term)),
  );

  return (
    <section id="agents" className={`wrap ${s.directory}`} aria-labelledby="agents-title">
      <h2 className="sr-only" id="agents-title">Supported agents</h2>
      <div className={s.toolbar}>
        <div className={s.filters} role="group" aria-label="Connection type">
          {filters.map(({ id, label }) => (
            <button
              type="button"
              key={id}
              onClick={() => setFilter(id)}
              aria-pressed={filter === id}
              aria-controls="agent-list"
            >
              {label}
            </button>
          ))}
        </div>
        <label className={s.search}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <circle cx="6.75" cy="6.75" r="5" />
            <path d="m10.5 10.5 4 4" strokeLinecap="round" />
          </svg>
          <input
            type="search"
            aria-label="Find an agent"
            aria-controls="agent-list"
            placeholder="Find an agent"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      <div className={s.sheet}>
        <div className={s.head}>
          <span role="status">{results.length} {results.length === 1 ? "agent" : "agents"}</span>
          <span>Available integrations</span>
          <span>Setup</span>
        </div>
        <ul id="agent-list" className={s.list}>
          {results.map((agent) => (
            <li key={agent.name}>
              <a href={agent.href} target="_blank" rel="noreferrer" className={s.name}>
                <img
                  src={LOGO_OVERRIDES[agent.name] ?? agent.logo}
                  alt=""
                  width={34}
                  height={34}
                  loading="lazy"
                  decoding="async"
                />
                {agent.name}
              </a>
              <span className={s.detail}>{agent.detail}</span>
              <Setup agent={agent} />
            </li>
          ))}
        </ul>
        {!results.length && (
          <div className={s.empty}>
            <p>No agents match this search.</p>
            <button type="button" onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button>
          </div>
        )}
      </div>
      <p className={s.note}>Using a different client? <a href="#install">See the MCP and REST examples below.</a></p>
    </section>
  );
}
