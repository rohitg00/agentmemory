import Link from "next/link";
import type { CSSProperties } from "react";

import { Reveal } from "./client";
import { VectorSearch } from "./VectorSearch";
import s from "./InfraTiles.module.css";

const REQUESTS = [
  { line: "POST 127.0.0.1:3111/agentmemory/mcp", status: "401", note: "no token", ok: false },
  { line: "POST 127.0.0.1:3111/agentmemory/mcp", status: "200", note: "Bearer secret", ok: true },
  { line: "POST .../mcp  Origin: evil.example", status: "403", note: "origin not allowed", ok: false },
];

function Boundary() {
  return (
    <div className={s.panel} role="group" aria-label="Example: requests to the local server">
      <div className={s.panelHead}>
        <span className="mono">bind 127.0.0.1</span>
        <span className="mono">auth on</span>
      </div>
      <ul className={s.reqs}>
        {REQUESTS.map((req, i) => (
          <li key={i} className={s.req} style={{ "--rd": `${250 + i * 90}ms` } as CSSProperties}>
            <span className={`mono ${s.reqLine}`}>{req.line}</span>
            <span className={`mono ${req.ok ? s.reqOk : s.reqNo}`}>{req.status}</span>
            <span className={`mono ${s.reqNote}`}>{req.note}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const ROWS = [0.92, 0.7, 0.84, 0.6, 0.88, 0.74, 0.66, 0.8];

function Compaction() {
  return (
    <div className={s.ctx} aria-hidden="true">
      <div className={s.ctxHead}>
        <span className="mono">context window</span>
        <span className={`mono ${s.ctxFull}`}>full</span>
      </div>
      <div className={s.ctxMem}>
        <span className="mono">agentmemory</span>
        <span className={`mono ${s.ctxTag}`}>PreCompact · re-injected</span>
      </div>
      <div className={s.ctxRows}>
        {ROWS.map((w, i) => (
          <span key={i} className={s.ctxRow} style={{ width: `${w * 100}%`, "--rd": `${200 + i * 110}ms` } as CSSProperties} />
        ))}
        <span className={`mono ${s.ctxSummary}`}>compacted summary</span>
      </div>
    </div>
  );
}

export function InfraTiles() {
  return (
    <section className={s.section} aria-label="How agentmemory runs">
      <div className="wrap">
        <VectorSearch />
        <div className={s.row}>
          <Reveal className={s.tile}>
            <h2>Local by default</h2>
            <p>The local API requires a secret and listens on your machine. You can also host it on your own server.</p>
            <div className={s.art}>
              <Boundary />
            </div>
            <Link className="src" href="/security">
              security model
            </Link>
          </Reveal>
          <Reveal className={s.tile} delay={80}>
            <h2>Keep context after compaction</h2>
            <p>On supported integrations, enable the PreCompact hook to restore memory context around compaction.</p>
            <div className={s.art}>
              <Compaction />
            </div>
            <Link className="src" href="/how-it-works#value">
              what your agent gets
            </Link>
          </Reveal>
        </div>
      </div>
    </section>
  );
}
