"use client";

import { useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { AGENTS, AGENT_INSTALL_PROMPT, INSTALL_CMD, LISTINGS, REPO_URL, agentCommand, agentPath, type Agent } from "@/lib/site";
import { skillCommand } from "@/lib/agent-guides";
import { MCP_JSON, MCP_SETUP, REST_CURL } from "@/lib/rest";
import { CopyButton } from "./client";
import { ShellCommand } from "./ShellCommand";
import { AgentPicker } from "./AgentPicker";
import s from "./Install.module.css";

const HTTP_JSON = `{
  "mcpServers": {
    "agentmemory": {
      "type": "http",
      "url": "http://localhost:3111/agentmemory/mcp",
      "headers": { "Authorization": "Bearer <secret>" }
    }
  }
}`;

const OTHER = [
  {
    id: "stdio",
    tab: "MCP over stdio",
    note: MCP_SETUP + " On Windows, use cmd as the command and start the arguments with /c and npx.",
    code: MCP_JSON,
  },
  {
    id: "http",
    tab: "MCP over HTTP",
    note: "Replace <secret> with AGENTMEMORY_SECRET or the value in ~/.agentmemory/secret. For a remote server, use its HTTPS URL.",
    code: HTTP_JSON,
  },
  {
    id: "rest",
    tab: "REST",
    note: "Search from any HTTP client. Replace <secret> with AGENTMEMORY_SECRET or the value in ~/.agentmemory/secret.",
    code: REST_CURL,
  },
];

export function ClientExamples() {
  const [otherId, setOtherId] = useState(OTHER[0]!.id);
  const other = OTHER.find((o) => o.id === otherId) ?? OTHER[0]!;
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = OTHER.length - 1;
    let next = index;
    if (event.key === "ArrowRight") next = index === last ? 0 : index + 1;
    else if (event.key === "ArrowLeft") next = index === 0 ? last : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    else return;
    event.preventDefault();
    setOtherId(OTHER[next]!.id);
    tabs.current[next]?.focus();
  };
  return (
    <details className={s.examples} id="client-examples">
      <summary>Connect a custom client over MCP or REST</summary>
      <div className={s.options}>
        <div className={s.tabs} role="tablist" aria-label="Connection type">
          {OTHER.map((o, i) => (
            <button
              key={o.id}
              ref={(node) => { tabs.current[i] = node; }}
              type="button"
              role="tab"
              id={`other-tab-${o.id}`}
              aria-selected={o.id === other.id}
              aria-controls="other-panel"
              tabIndex={o.id === other.id ? 0 : -1}
              onKeyDown={(event) => onTabKey(event, i)}
              onClick={() => setOtherId(o.id)}
            >
              {o.tab}
            </button>
          ))}
        </div>
        <CopyButton key={other.id} text={other.code} label={`Copy ${other.tab} example`}
          labels={{ idle: "Copy example", done: "Copied" }} className="btn btn-ghost" />
      </div>
      <div id="other-panel" role="tabpanel" tabIndex={0} aria-labelledby={`other-tab-${other.id}`}>
        <p>{other.note}</p>
        <pre><code>{other.code}</code></pre>
      </div>
    </details>
  );
}

export function MemorySkills({ agent, heading: Heading = "h3" }: { agent: Agent; heading?: "h2" | "h3" }) {
  const command = skillCommand(agent);
  const bundled = !command;
  return (
    <>
      <Heading>{bundled ? "Memory skills included" : "Add memory skills"}</Heading>
      <p>{bundled
        ? "This connector installs the skills for you. Add --with-mcp to the connection command for the full toolset."
        : "Teach your agent when to save decisions, recall context and hand off work. Skip this if your plugin includes skills."}
        {" "}<a href={REPO_URL + "/tree/main/plugin/skills"}>Browse skills <span aria-hidden="true">↗</span></a>
      </p>
      {command && <ShellCommand command={command} />}
    </>
  );
}

export function Install() {
  const [pick, setPick] = useState(AGENTS[0]);
  const command = agentCommand(pick);
  const guide = agentPath(pick);
  return (
    <section id="install" className={`section ${s.install}`} aria-labelledby="install-title">
      <div className="wrap">
        <div className={s.heading}>
          <div>
            <span className="eyebrow">Install</span>
            <h2 className="section-title" id="install-title">Connect your first agent</h2>
            <nav aria-label="Plugin listings" className={s.listings}>
              {Object.values(LISTINGS).map(({ label, url }) => (
                <a key={url} href={url}>{label} <span aria-hidden="true">↗</span></a>
              ))}
            </nav>
          </div>
          <CopyButton text={AGENT_INSTALL_PROMPT} label="Copy setup prompt for a coding agent"
            labels={{ idle: "Copy setup prompt", done: "Prompt copied" }} className="btn btn-ghost" />
        </div>
        <div className={s.row}>
          <div>
            <h3>Run setup in a terminal</h3>
            <p>Use Node.js 20 or newer. Keep the server running. You can also build the <a href="/docs/guides/native-servers">experimental Rust or Blood server</a> from source.</p>
          </div>
          <ShellCommand command={INSTALL_CMD} />
        </div>
        <div className={s.row}>
          <div className={s.connect}>
            <div>
              <h3 id="agent-picker-title">Choose your agent</h3>
              <a href={guide}>Setup guide <span aria-hidden="true">→</span></a>
            </div>
            <AgentPicker selected={pick} onSelect={setPick} />
          </div>
          {pick.plugin ? (
            <div className={s.instructions}>
              <p>{pick.plugin.note} <a href={pick.href}>Review installation ↗</a></p>
              <ShellCommand command={pick.plugin.install} />
            </div>
          ) : pick.listing?.url === LISTINGS.orca.url ? (
            <div className={s.instructions}>
              <a href={pick.listing.url}>Open {pick.listing.label} <span aria-hidden="true">↗</span></a>
              <p>Review the requested access, then start a new agent. The setup guide also covers manual installation.</p>
            </div>
          ) : command ? (
            <div className={s.instructions}>
              <ShellCommand command={command} />
              {(pick.command || pick.connect === "cursor" || pick.connect?.includes("--with-hooks")) && <p>{pick.detail}</p>}
            </div>
          ) : (
            <div className={s.instructions}>
              <p>{pick.detail}</p>
              <a href={guide}>View {pick.name} {pick.support === "rest" ? "REST example" : "MCP configuration"} <span aria-hidden="true">→</span></a>
            </div>
          )}
        </div>
        {!pick.plugin && (pick.connect || pick.skill) && (
          <div id="skills" className={`${s.row} ${s.skills}`}>
            <MemorySkills agent={pick} />
          </div>
        )}
        <ClientExamples />
        <div className={s.after}>
          <p>Check saved memories in the <a href="http://127.0.0.1:3113" target="_blank" rel="noreferrer">local viewer <span aria-hidden="true">↗</span></a> after setup.</p>
          <a href={REPO_URL + "/blob/main/INSTALL_FOR_AGENTS.md"}>Installation guide <span aria-hidden="true">↗</span></a>
        </div>
      </div>
    </section>
  );
}
