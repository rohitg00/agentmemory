"use client";

import { useState } from "react";
import { src } from "@/lib/site";
import { useSceneVisibility } from "./useSceneVisibility";
import s from "./ContextFunnel.module.css";

const TOTAL = 195;
const MATCHES = [
  { index: 41, tokens: 128, title: "Set the theme before first paint" },
  { index: 101, tokens: 96, title: "Read the saved preference first" },
  { index: 163, tokens: 160, title: "Reproduce the flash on a slow reload" },
  { index: 17, tokens: 128, title: "Skip color transitions during startup" },
  { index: 126, tokens: 128, title: "Use the system theme as a fallback" },
  { index: 188, tokens: 96, title: "Check the browser toolbar color" },
  { index: 66, tokens: 160, title: "Sync theme changes across tabs" },
  { index: 151, tokens: 128, title: "Add a dark mode screenshot test" },
  { index: 88, tokens: 160, title: "Test with storage disabled" },
  { index: 3, tokens: 96, title: "Document theme defaults" },
];
const RANKS = new Map(MATCHES.map((match, i) => [match.index, i]));
const THRESHOLDS: number[] = [];
for (const { tokens } of MATCHES) {
  THRESHOLDS.push((THRESHOLDS.at(-1) ?? 0) + tokens);
}

export function ContextFunnel() {
  const grid = useSceneVisibility<HTMLDivElement>();
  const [scanning, setScanning] = useState(true);
  const [budget, setBudget] = useState(512);
  const [highlight, setHighlight] = useState<number>();
  const count = THRESHOLDS.filter((cost) => cost <= budget).length;
  const used = THRESHOLDS[count - 1];
  const next = THRESHOLDS[count];
  const summary = `${count} of ${MATCHES.length} matches fit, using ${used} estimated tokens.`;

  return (
    <section id="value" className="section" aria-labelledby="value-h">
      <div className="wrap">
        <div className="section-head">
          <span className="eyebrow">Recall</span>
          <h2 id="value-h">What fits in the next session?</h2>
          <p>
            A search finds {MATCHES.length} matches across {TOTAL} records. Adjust the budget to see which
            previews reach the agent, in order of relevance.
          </p>
        </div>

        <div className={s.figure} onFocus={() => setScanning(false)}>
          <div className={s.controls}>
            <div>
              <span className={s.label}>Example task</span>
              <h3>Fix the white flash when dark mode loads.</h3>
            </div>
            <div className={s.slider}>
              <div className={s.row}>
                <label htmlFor="recall-budget">Recall budget</label>
                <span className="mono">{budget} tokens</span>
              </div>
              <input
                id="recall-budget"
                onPointerDown={() => setScanning(false)}
                type="range"
                min={THRESHOLDS[0]}
                max={THRESHOLDS[THRESHOLDS.length - 1]}
                step={32}
                value={budget}
                aria-valuetext={`${budget} tokens. ${summary}`}
                onChange={(event) => setBudget(event.currentTarget.valueAsNumber)}
              />
              <p>{next ? `${next - budget} more tokens to fit the next preview.` : "All matching previews fit."}</p>
            </div>
          </div>
          <div className={s.diagram}>
            <div className={s.history}>
              <div className={s.row}>
                <span>History</span>
                <span className="mono">{TOTAL} records</span>
              </div>
              <div ref={grid} className={s.grid} data-scan={scanning} role="img" aria-label={`History from three agents. ${summary}`}>
                {Array.from({ length: TOTAL }, (_, index) => {
                  const rank = RANKS.get(index);
                  return (
                    <span
                      key={index}
                      className={rank === undefined ? undefined : rank < count ? s.included : s.waiting}
                      style={rank === undefined ? undefined : { animationDelay: `${rank * 75}ms` }}
                      data-active={rank !== undefined && rank === highlight ? true : undefined}
                    />
                  );
                })}
              </div>
              <div className={s.legend}>
                <span>{count} included</span>
                <span>{MATCHES.length - count} over budget</span>
                <span>{TOTAL - MATCHES.length} unrelated</span>
              </div>
            </div>
            <div className={s.results}>
              <div className={s.row}>
                <span>Next session</span>
                <output htmlFor="recall-budget" className="mono">{used} / {budget} tokens</output>
              </div>
              <ol onMouseLeave={() => setHighlight(undefined)}>
                {MATCHES.map((item, rank) => (
                  <li key={item.index}>
                    <button
                      type="button"
                      data-fits={rank < count}
                      aria-label={`${item.title}. ${item.tokens} tokens. ${rank < count ? "Included" : "Over budget"}. Set budget to ${THRESHOLDS[rank]} tokens.`}
                      onClick={() => {
                        setScanning(false);
                        setBudget(THRESHOLDS[rank]);
                      }}
                      onMouseEnter={() => setHighlight(rank)}
                      onFocus={() => setHighlight(rank)}
                      onBlur={() => setHighlight(undefined)}
                    >
                      <span>{item.title}</span>
                      <span className="mono">{item.tokens}</span>
                    </button>
                  </li>
                ))}
              </ol>
              <p>Select a row to fit every preview through that rank.</p>
            </div>
          </div>
          <p className={s.note}>
            Illustrative token estimates for previews from Claude Code, Grok Build and Codex.
            The full records stay in memory.
          </p>
        </div>

        <ul className={s.outcomes}>
          <li>
            <span className={s.big}>Scope</span>
            <span className={s.what}>Filter by project and agent, then choose saved memories or tool activity.</span>
            <a className="src" href={src.recall} target="_blank" rel="noreferrer">
              recall guide
            </a>
          </li>
          <li>
            <span className={s.big}>Budget</span>
            <span className={s.what}>Set a token budget for result previews. The estimate excludes response metadata.</span>
            <a className="src" href={src.recall + "#budgeted-recall"} target="_blank" rel="noreferrer">
              context budgets
            </a>
          </li>
          <li>
            <span className={s.big}>Sources</span>
            <span className={s.what}>Use a result ID to retrieve the full record behind a shortened preview.</span>
            <a className="src" href={src.recall + "#recover-full-content"} target="_blank" rel="noreferrer">
              source expansion
            </a>
          </li>
        </ul>
      </div>
    </section>
  );
}
