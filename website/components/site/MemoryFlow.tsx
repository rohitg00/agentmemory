"use client";

import { useState, type ReactNode } from "react";
import { loginFix } from "./handoff-example";
import { useSceneVisibility } from "./useSceneVisibility";
import s from "./MemoryFlow.module.css";

const steps = [
  { name: "Capture", detail: <>A Claude Code hook tells the local server that <code>{loginFix.file}</code> changed.</> },
  { name: "Store", detail: <>AgentMemory stores the edit on disk as an observation linked to the <code>{loginFix.project}</code> session.</> },
  { name: "Recall", detail: <>In the same project, Codex searches for <code>refresh.ts</code> and finds the earlier edit.</> },
];

export function MemoryFlow({ children }: { children: ReactNode }) {
  const ref = useSceneVisibility<HTMLElement>();
  const [active, setActive] = useState(0);
  const [mode, setMode] = useState<"step" | "play" | "still">("step");
  const playing = mode === "play";

  function advance() {
    if (active === steps.length - 1) setMode("still");
    else setActive(active + 1);
  }

  function togglePlayback() {
    if (!playing) setActive(0);
    setMode(playing ? "still" : "play");
  }

  return (
    <figure ref={ref} className={s.figure} data-flow={steps[active].name} data-mode={mode}>
      <div key={`${mode}-${active}`}>
        {children}
        {playing && <span className={s.timer} onAnimationEnd={advance} aria-hidden="true" />}
      </div>
      <div className={s.steps} role="group" aria-label="Follow a file edit">
        {steps.map(({ name }, index) => (
          <button type="button" key={name} aria-pressed={active === index} aria-controls="flow-caption"
            onClick={event => {
              setMode(event.detail > 0 ? "step" : "still");
              setActive(index);
            }}>
            <span className="mono" aria-hidden="true">0{index + 1}</span>{name}
          </button>
        ))}
        <button type="button" className={s.play} aria-label={playing ? "Stop playback" : "Play memory flow"}
          onClick={togglePlayback}>
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="currentColor">
            {playing ? <rect x="4" y="4" width="12" height="12" rx="2" /> : <path d="M5 3q0-1 1-.5l11 7q.8.5 0 1l-11 7q-1 .5-1-.5Z" />}
          </svg>
        </button>
      </div>
      <figcaption id="flow-caption" aria-live="polite" aria-atomic="true">
        {steps.map(({ name, detail }, i) => (
          <span key={name} data-active={i === active}>{detail}</span>
        ))}
      </figcaption>
    </figure>
  );
}
