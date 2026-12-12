"use client";

import { useEffect, useRef, useState } from "react";
import { AGENTS, INSTALL_CMD, agentCommand, agentId, type Agent } from "@/lib/site";
import { MCP_JSON } from "@/lib/rest";
import { AgentMark, matchesAgent } from "./AgentPicker";
import { ClientExamples, MemorySkills, REST_CURL } from "./Install";
import { CopyButton } from "./client";
import { ShellCommand } from "./ShellCommand";
import s from "./Agents.module.css";

const filters = [
  { id: "all", label: "All" },
  { id: "plugin", label: "Native" },
  { id: "mcp", label: "MCP" },
  { id: "rest", label: "REST" },
] as const;

function Setup({ agent }: { agent: Agent }) {
  const rest = agent.support === "rest";
  const type = rest ? "REST" : "MCP";
  const config = rest ? REST_CURL : agent.config ?? MCP_JSON;
  const command = agentCommand(agent);
  return (
    <article key={agent.name} className={s.guide} aria-labelledby="selected-agent">
      <header>
        <AgentMark agent={agent} />
        <div>
          <h2 id="selected-agent">{agent.name}</h2>
          <p>{agent.detail}</p>
        </div>
        <a className={s.external} href={agent.href} target="_blank" rel="noreferrer" aria-label={`Visit ${agent.name}`}>
          {agent.config || agent.command || agent.href.includes("/docs/") ? "Docs" : "Website"} <span aria-hidden="true">↗</span>
        </a>
      </header>
      <ol>
        <li>
          <h3>Start the local server</h3>
          <p>Run once with Node.js 20 or newer. Skip this if AgentMemory is already running.</p>
          <ShellCommand command={INSTALL_CMD} />
        </li>
        <li>
          {command ? (
            <>
              <h3>Connect {agent.name}</h3>
              {agent.connect && <p>{agent.connect.includes("--with-hooks")
                ? "This command enables capture hooks. Review the changes before you confirm."
                : "If you already chose this agent during setup, skip this command."}</p>}
              <ShellCommand command={command} />
              {agent.connect === "cursor" && (
                <p>For capture, follow the <a href="https://github.com/rohitg00/agentmemory/tree/main/integrations/cursor">desktop plugin guide ↗</a>. In a terminal, use <a href="#agent/grok-build-tui">Grok Build TUI</a>.</p>
              )}
              {agentId(agent) === "antigravity-cli" && (
                <details className={s.legacy}>
                  <summary>Still using Gemini CLI?</summary>
                  <p>The older client reads ~/.gemini/settings.json. Use this command only for that client.</p>
                  <ShellCommand command={`${INSTALL_CMD} connect gemini-cli`} />
                </details>
              )}
            </>
          ) : (
            <>
              <h3>{rest ? "Try a local search" : "Add the MCP server"}</h3>
              <p>{rest ? "Replace <secret> with your local server secret. Use the same HTTP request from your client."
                : agent.config ? "Use agentmemory as the server name. Keep your existing servers."
                : "Merge this entry into the mcpServers object in your client’s configuration."}</p>
              <div className={s.config}>
                <CopyButton text={config} label={`Copy ${type} configuration for ${agent.name}`}
                  labels={{ idle: "Copy", done: "Copied" }} className={s.copy} />
                <pre>{config}</pre>
              </div>
            </>
          )}
        </li>
        {(agent.connect || agent.skill) && <li><MemorySkills agent={agent} /></li>}
        <li>
          <h3>{rest ? "Check the response" : "Verify recall"}</h3>
          {rest ? (
            <p>Check for a successful response. The results can be empty until you save a memory.
              {" "}<a href="/openapi.json">View REST endpoints ↗</a></p>
          ) : (
            <p>Restart {agent.name}. Ask it to save your project’s test command, then start a new session
              in the same project and ask which command to run. <a href="http://127.0.0.1:3113" target="_blank" rel="noreferrer">Check the local viewer ↗</a></p>
          )}
        </li>
      </ol>
    </article>
  );
}

export function Agents() {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | Agent["support"]>("all");
  const [selected, setSelected] = useState(AGENTS[0]);
  const list = useRef<HTMLDivElement>(null);
  const results = AGENTS.filter((a) =>
    (filter === "all" || a.support === filter || (filter === "mcp" && a.support === "plugin")) &&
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
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    const panel = list.current;
    const button = panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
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
                  list.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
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
              <button type="button" key={agent.name} data-connect={agent.connect} data-agent={agentId(agent)} aria-pressed={agent === current}
                aria-controls="setup-guide" tabIndex={agent === current ? 0 : -1} onClick={() => select(agent)}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                  e.preventDefault();
                  const next = (i + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
                  select(results[next]);
                  list.current?.querySelectorAll("button")[next]?.focus({ preventScroll: true });
                }}>
                <AgentMark agent={agent} />
                {agent.name}
                <span className={s.kind}>{agent.support === "plugin" ? "Native" : agent.support.toUpperCase()}</span>
              </button>
            ))}
          </div>
          {!current && <button type="button" className={s.clear} onClick={() => {setQuery(""); setFilter("all");}}>Clear filters</button>}
        </div>
        <div id="setup-guide" className={s.panel}>
          <span className="sr-only" aria-live="polite">{current ? `Setup for ${current.name}` : "No matching agents"}</span>
          {current ? <Setup agent={current} /> : <p>No agents match this search. Try a different name or connection type.</p>}
        </div>
      </div>
      <ClientExamples />
    </section>
  );
}
