"use client";

import { useState } from "react";
import { loginFix } from "./handoff-example";
import { MemoryScene } from "./MemoryScene";
import s from "./MemoryWalkthrough.module.css";

const memory = `${loginFix.decision} Refresh runs in ${loginFix.file}. Verify with ${loginFix.test}.`;

const sources = ["obs_02", "obs_03", "obs_04", "obs_05"];
const searchIndex = [
  ["login", "obs_01"],
  ["session", "obs_02"],
  ["auth", sources.join(" · ")],
  ["refresh", "obs_04"],
  ["passed", "obs_05"],
] as const;

const stages = [
  {
    label: "Capture",
    title: "The login bug",
    body: "A developer fixes a session timeout on Monday. With capture hooks enabled, the agent sends each tool call to the local server on port 3111.",
    time: "Monday · 14:02",
    source: "Agent session",
    rows: [
      ["Prompt", "Login fails after about 15 minutes."],
      ["Read", "src/auth/session.ts"],
      ["Test", "npm test -- auth · 2 failed"],
      ["Edit", loginFix.file],
      ["Test", "npm test -- auth · 41 passed"],
    ],
  },
  {
    label: "Store",
    title: "A trail of observations",
    body: "AgentMemory stores the prompt, files and a bounded copy of the tool output. Each observation links back to the session that produced it.",
    time: "Monday · 14:03",
    source: "Local store",
    rows: [
      ["obs_01", "Login fails after about 15 minutes."],
      ["obs_02", "Read src/auth/session.ts"],
      ["obs_03", "2 auth tests failed"],
      ["obs_04", "Changed src/auth/refresh.ts"],
      ["obs_05", "41 auth tests passed"],
    ],
  },
  {
    label: "Index",
    title: "How the fix becomes searchable",
    body: "Keyword search can match the exact filename. With embeddings enabled, semantic search can also connect a phrase like “signed out too soon” to a session timeout.",
    time: "Monday · 14:03",
    source: "Search index",
    rows: searchIndex,
    terms: searchIndex.map(([term]) => term),
  },
  {
    label: "Consolidate",
    title: "One memory, four sources",
    body: "With a model provider configured, AgentMemory can summarize related observations into a memory. The original events stay linked so you can check the summary.",
    time: "Monday · 14:08",
    source: "Saved memory",
    terms: sources,
    rows: [
      ["Project", loginFix.project],
      ["Memory", memory],
      ["Sources", sources.join(" · ")],
    ],
  },
  {
    label: "Recall",
    title: "A different agent picks up the fix",
    body: "On Tuesday, a new session needs the same code. The agent gets the project memory in context, including the file to open and the command to check its work.",
    time: "Tuesday · 09:41",
    source: "New session",
    rows: [
      ["Prompt", "Add a “remember me” option to login."],
      ["Context", memory],
      ["Read", loginFix.file],
      ["Test", loginFix.test],
    ],
  },
] as const;

export function MemoryWalkthrough() {
  const [{ step, animate }, setStep] = useState({ step: 0, animate: true });
  const next = (step + 1) % stages.length;

  return (
    <section id="how" className="section" aria-labelledby="how-title">
      <div className="wrap">
        <div className="section-head">
          <span className="eyebrow">How it works</span>
          <h2 id="how-title">From a bug fix to the next session.</h2>
          <p>Follow a login fix through two example sessions. Pick a step to see what gets saved and what the next agent receives.</p>
        </div>
        <div className={s.demo} data-animate={animate}>
          <div className={s.steps} role="group" aria-label="Follow the login fix">
            {stages.map(({ label }, i) => (
              <button key={label} type="button" aria-pressed={step === i} aria-controls="memory-example" onClick={event => setStep({ step: i, animate: event.detail > 0 })}>
                <span className="mono" aria-hidden="true">0{i + 1}</span>{label}
              </button>
            ))}
          </div>
          <div className={s.content}>
            <div id="memory-example" className={s.panels} aria-live="polite" aria-atomic="true">
              {stages.map((stage, i) => (
                <div key={stage.label} className={s.panel} data-active={step === i}>
                  <div className={s.description}>
                    <h3>{stage.title}</h3>
                    <p>{stage.body}</p>
                    <div className={s.field}>
                      {step === i && ("terms" in stage ? (
                        <MemoryScene scene={stage.label} animate={animate} terms={stage.terms} />
                      ) : (
                        <MemoryScene scene={stage.label} animate={animate} />
                      ))}
                    </div>
                  </div>
                  <figure className={s.log}>
                    <figcaption>{stage.source}<span className="mono">{stage.time}</span></figcaption>
                    <dl>
                      {stage.rows.map(([key, value], index) => (
                        <div key={index} className={value === memory ? s.memory : undefined}>
                          <dt>{key}</dt>
                          <dd>{value}</dd>
                        </div>
                      ))}
                    </dl>
                  </figure>
                </div>
              ))}
            </div>
          </div>
          <div className={s.controls}>
            <span>Step {step + 1} of {stages.length}</span>
            <button type="button" onClick={event => setStep({ step: next, animate: event.detail > 0 })} aria-controls="memory-example">
              {next ? "Next · " + stages[next].label : "Start again"} <span aria-hidden="true">{next ? "→" : "↺"}</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
