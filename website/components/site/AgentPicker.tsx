"use client";

import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { AGENTS, agentId, type Agent } from "@/lib/site";
import s from "./AgentPicker.module.css";

type Props = { selected: Agent; onSelect: (agent: Agent) => void };

function hideFailedImage(image: HTMLImageElement | null) {
  // A server-rendered image can finish loading before React attaches onError.
  if (image?.complete && !image.naturalWidth) image.hidden = true;
}

export function AgentMark({ agent, className }: { agent: Pick<Agent, "name" | "logo">; className?: string }) {
  return (
    <span className={className ? `${s.mark} ${className}` : s.mark} aria-hidden="true" data-letter={agent.name[0]}>
      {agent.logo && (
        <img
          key={agent.name}
          ref={hideFailedImage}
          src={agent.logo}
          alt="" width="24" height="24" loading="lazy"
          onError={(event) => hideFailedImage(event.currentTarget)}
        />
      )}
    </span>
  );
}

function normalize(value: string) {
  return value.toLowerCase().replace(/[\s_-]+/g, "");
}

export function matchesAgent(agent: Agent, query: string) {
  const term = normalize(query);
  return [agent.name, agentId(agent), ...(agent.aliases ?? [])].some((name) => normalize(name).includes(term));
}

export function AgentPicker({ selected, onSelect }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const matches = AGENTS.filter((a) => matchesAgent(a, query));

  function show(text = "") {
    setQuery(text);
    setActive(text ? 0 : AGENTS.indexOf(selected));
    setOpen(true);
  }

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function choose(agent: Agent) {
    onSelect(agent);
    close();
  }

  useLayoutEffect(() => {
    if (!open) return;
    const panel = menu.current!;
    const button = trigger.current!;
    const viewport = window.visualViewport;
    function place() {
      const rect = button.getBoundingClientRect();
      const offset = viewport?.offsetTop ?? 0;
      const top = Math.max(offset, 72);
      const bottom = offset + (viewport?.height ?? window.innerHeight) - 10;
      const flip = bottom - rect.bottom < 316 && rect.top - top > bottom - rect.bottom;
      // A software keyboard can cover the trigger after the input gets focus.
      const edge = flip ? Math.min(rect.top - 6, bottom) : Math.max(rect.bottom + 6, top);
      const gap = flip ? rect.top - edge : edge - rect.bottom;
      panel.dataset.side = flip ? "above" : "below";
      panel.style.setProperty("--gap", `${gap}px`);
      panel.style.maxHeight = `${Math.max(112, flip ? edge - top : bottom - edge)}px`;
    }
    function scroll() {
      const rect = button.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) setOpen(false);
      else place();
    }
    function dismiss(event: Event) {
      if (event.target instanceof Node && !panel.contains(event.target) && !button.contains(event.target)) setOpen(false);
    }
    place();
    search.current?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", dismiss);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", scroll);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", scroll);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const box = list.current!;
    const row = box.children[active] as HTMLElement | undefined;
    if (!row) return;
    const bottom = row.offsetTop + row.offsetHeight;
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop;
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight;
  }, [active, query, open]);

  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const { key } = event;
    const count = matches.length;
    if (key === "Escape") close();
    else if (key === "Enter" && matches[active]) choose(matches[active]);
    else if (key === "ArrowDown" && count) setActive((active + 1) % count);
    else if (key === "ArrowUp" && count) setActive((active + count - 1) % count);
    else if (key === "Home" && !query) setActive(0);
    else if (key === "End" && !query) setActive(count - 1);
    else return;
    event.preventDefault();
  }

  return (
    <div className={s.picker}>
      <button
        ref={trigger} className={s.trigger} type="button" id="connect-agent"
        aria-labelledby="agent-picker-title agent-picker-current"
        aria-haspopup="listbox" aria-expanded={open} aria-controls="connect-agent-list"
        onMouseDown={(e) => { if (open) e.preventDefault(); }}
        onClick={() => open ? close() : show()}
        onKeyDown={(event) => {
          if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") show();
          else if (event.key.length === 1 && event.key !== " ") show(event.key);
          else return;
          event.preventDefault();
        }}
      >
        <AgentMark agent={selected} />
        <span id="agent-picker-current">{selected.name}</span>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m5 6 3-3 3 3M5 10l3 3 3-3" />
        </svg>
      </button>
      <div ref={menu} className={s.panel} hidden={!open} onMouseDown={(e) => {
        if (e.target !== search.current) e.preventDefault();
      }}>
        <div className={s.search}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <circle cx="6.75" cy="6.75" r="5" />
            <path d="m10.5 10.5 4 4" strokeLinecap="round" />
          </svg>
          <input
            ref={search} role="combobox" aria-expanded={open} aria-controls="connect-agent-list"
            aria-autocomplete="list" aria-activedescendant={matches.length ? `connect-option-${active}` : undefined}
            aria-label="Search agents" placeholder="Search agents"
            autoComplete="off" autoCapitalize="off" spellCheck={false} enterKeyHint="go"
            value={query} onChange={(e) => { setQuery(e.target.value); setActive(0); }}
            onKeyDown={onKey} onBlur={() => setOpen(false)}
          />
          <span role="status" className="mono">{matches.length}<span className="sr-only"> results</span></span>
        </div>
        <ul tabIndex={-1} id="connect-agent-list" ref={list} role="listbox" aria-label="Agents" className={s.list}>
          {matches.map((agent, index) => (
            <li
              key={agent.name} role="option" aria-selected={agent === selected}
              data-connect={agent.connect} data-agent={agentId(agent)} data-active={index === active || undefined} id={`connect-option-${index}`}
              onClick={() => choose(agent)} onMouseMove={() => setActive(index)}
            >
              <AgentMark agent={agent} />
              {agent.name}
              {agent === selected && (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m3 8 3.5 3.5 6.5-7" />
                </svg>
              )}
            </li>
          ))}
        </ul>
        {!matches.length && <p className={s.empty}>No matching agents. Try a different name.</p>}
      </div>
    </div>
  );
}
