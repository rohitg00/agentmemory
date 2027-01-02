"use client";

import { useEffect, useRef, useState } from "react";
import { AGENTS, INSTALL_CMD, agentId, agentPath, type Agent } from "@/lib/site";
import { guideFor, start } from "@/lib/agent-guides";
import { AgentMark, matchesAgent } from "./AgentPicker";
import { ClientExamples, MemorySkills } from "./Install";
import { CopyButton } from "./client";
import { ShellCommand } from "./ShellCommand";
import s from "./Agents.module.css";

const filters = [
  { id: "all", label: "All" },
  { id: "plugin", label: "Native" },
  { id: "mcp", label: "MCP" },
  { id: "rest", label: "REST" },
] as const;

function DirectConnection({ agent, setup }: { agent: Agent; setup: ReturnType<typeof guideFor>["setup"] }) {
  return (
    <>
      <p>{setup.note}</p>
      {setup.type === "terminal" ? <ShellCommand command={setup.value} /> : (
        <div className={s.config}>
          <CopyButton text={setup.value} label={`Copy ${setup.type === "rest" ? "REST" : "MCP"} configuration for ${agent.name}`}
            labels={{ idle: "Copy", done: "Copied" }} className={s.copy} />
          <pre>{setup.value}</pre>
        </div>
      )}
    </>
  );
}

export function Setup({ agent, standalone = false }: { agent: Agent; standalone?: boolean }) {
  const guide = guideFor(agent);
  const rest = agent.support === "rest";
  const Step = standalone ? "h2" : "h3";
  const action = agent.plugin ? "Install in" : "Connect";
  return (
    <article key={agent.name} className={s.guide} aria-labelledby="selected-agent">
      <header>
        <AgentMark agent={agent} />
        <div>
          {standalone
            ? <h1 id="selected-agent">AgentMemory for {agent.name}</h1>
            : <h2 id="selected-agent">{agent.name}</h2>}
          <p>
            {agent.detail}
            {guide.listing && <> <a href={guide.listing.url}>Open {guide.listing.label} <span aria-hidden="true">↗</span></a></>}
          </p>
        </div>
        <a className={s.external} href={standalone ? agent.href : agentPath(agent)}
          aria-label={standalone ? `Visit ${agent.name}` : `Open ${agent.name} setup guide`}>
          {standalone ? "Docs" : "Guide"} <span aria-hidden="true">{standalone ? "↗" : "→"}</span>
        </a>
      </header>
      <ol>
        <li>
          <Step>Start the local server</Step>
          <p>{start}</p>
          <ShellCommand command={INSTALL_CMD} />
        </li>
        <li>
          <Step>{rest ? "Try a local search" : `${action} ${agent.name}`}</Step>
          {guide.mcpAlternative ? (
            <>
              <p>{guide.setup.note} <a href={guide.docs}>Review installation ↗</a></p>
              <ShellCommand command={guide.setup.value} />
              <details className={s.legacy}>
                <summary>Use MCP instead of the plugin</summary>
                <DirectConnection agent={agent} setup={guide.mcpAlternative} />
              </details>
            </>
          ) : <DirectConnection agent={agent} setup={guide.setup} />}
          {agent.connect === "cursor" && (
            <p>For capture, follow the <a href="https://github.com/rohitg00/agentmemory/tree/main/integrations/cursor">desktop plugin guide ↗</a>. In a terminal, use <a href="/agents/grok-build-tui">Grok Build TUI</a>.</p>
          )}
          {guide.legacyGeminiExtension && (
            <details className={s.legacy}>
              <summary>Still using Gemini CLI?</summary>
              <p>Only install this extension in the older Gemini CLI.</p>
              <ShellCommand command={guide.legacyGeminiExtension} />
              <p>For MCP only, use the gemini-cli connector.</p>
              <ShellCommand command={`${INSTALL_CMD} connect gemini-cli`} />
            </details>
          )}
        </li>
        {!agent.plugin && (agent.connect || agent.skill) && <li><MemorySkills agent={agent} heading={Step} /></li>}
        <li>
          <Step>{rest ? "Check the response" : "Verify recall"}</Step>
          <p>{guide.verify} {rest ? <a href="/openapi.json">View REST endpoints ↗</a>
            : <a href="http://127.0.0.1:3113" target="_blank" rel="noreferrer">Check the local viewer ↗</a>}</p>
        </li>
      </ol>
    </article>
  );
}

export function Agents() {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | Agent["support"]>("all");
  const [selected, setSelected] = useState(AGENTS[0]);
  const [interactive, setInteractive] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const results = AGENTS.filter((a) =>
    (filter === "all" || a.support === filter || (filter === "mcp" && a.support === "plugin" && a.mcp !== false)) &&
    matchesAgent(a, query),
  );
  const current = results.includes(selected) ? selected : results[0];

  function select(agent: Agent) {
    setSelected(agent);
    history.replaceState(history.state, "", "#agent/" + agentId(agent));
  }

  useEffect(() => {
    function sync() {
      const agent = AGENTS.find((a) =>
        [agentId(a), ...(a.aliases ?? [])].some((id) => location.hash === "#agent/" + id.toLowerCase().replaceAll(" ", "-")),
      );
      if (!agent) return;
      setFilter("all");
      setQuery("");
      setSelected(agent);
    }
    sync();
    setInteractive(true);
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    const panel = list.current;
    const button = panel?.querySelector<HTMLAnchorElement>('[aria-current="true"]');
    if (!panel || !button) return;
    if (button.offsetTop < panel.scrollTop || button.offsetTop + button.offsetHeight > panel.scrollTop + panel.clientHeight) {
      panel.scrollTop = button.offsetTop - panel.clientHeight / 3;
    }
  }, [current, query, filter]);

  return (
    <section id="agents" className={`wrap ${s.directory}`} aria-label="Supported agents">
      <div className={s.setup} id="install">
        <div className={s.browser}>
          <label className={s.search}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="6.75" cy="6.75" r="5" />
              <path d="m10.5 10.5 4 4" strokeLinecap="round" />
            </svg>
            <input type="search" aria-label="Find an agent" aria-controls="agent-list" placeholder="Find an agent"
              value={query} onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && current) {
                  select(current);
                  list.current?.querySelector<HTMLAnchorElement>('[aria-current="true"]')?.focus();
                }
              }} />
            <span role="status">{results.length}<span className="sr-only"> agents</span></span>
          </label>
          <div className={s.filters} role="group" aria-label="Connection type">
            {filters.map(({ id, label }) => (
              <button type="button" key={id} onClick={() => setFilter(id)} aria-pressed={filter === id}
                aria-controls="agent-list">{label}</button>
            ))}
          </div>
          <div className={s.list} id="agent-list" ref={list} role="group" aria-label="Choose an agent">
            {results.map((agent, i) => (
              <a href={agentPath(agent)} key={agent.name} data-connect={agent.connect} data-agent={agentId(agent)} aria-current={agent === current}
                aria-controls="setup-guide" tabIndex={interactive && agent !== current ? -1 : undefined} onClick={(event) => {
                  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
                  event.preventDefault();
                  select(agent);
                }}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                  e.preventDefault();
                  const next = (i + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
                  select(results[next]);
                  list.current?.querySelectorAll("a")[next]?.focus({ preventScroll: true });
                }}>
                <AgentMark agent={agent} />
                {agent.name}
                <span className={s.kind}>{agent.support === "plugin" ? "Native" : agent.support.toUpperCase()}</span>
              </a>
            ))}
          </div>
          {!current && <button type="button" className={s.clear} onClick={() => {setQuery(""); setFilter("all");}}>Clear filters</button>}
        </div>
        <div id="setup-guide" className={s.panel}>
          <span className="sr-only" aria-live="polite">{current ? `Setup for ${current.name}` : "No matching agents"}</span>
          {current ? <Setup agent={current} /> : <p>No matching agents. Try another name or connection type.</p>}
        </div>
      </div>
      <ClientExamples />
    </section>
  );
}
