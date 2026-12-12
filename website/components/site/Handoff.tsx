"use client";

import { useEffect, useRef, useState } from "react";
import { HeroTour } from "./HeroTour";
import { AGENT_GLYPHS } from "./hero-agents";
import { loginFix } from "./handoff-example";
import s from "./Handoff.module.css";

const steps = [
  {
    time: "Mon · 14:08",
    title: "Claude Code saves the fix",
    detail: "Sign-in failed after 15 minutes. Claude Code fixed token refresh and saved the test command with the change.",
  },
  {
    time: "Tue · 09:41",
    title: "Codex picks up the work",
    detail: "You ask for a “remember me” option. Codex recalls the login fix and opens the right file without asking where to start.",
  },
  {
    time: "Wed · 10:12",
    title: "Cursor checks the change",
    detail: "During review, Cursor finds the original timeout and runs the saved auth tests to check the new sign-in flow.",
  },
];

export function Handoff() {
  const [tour, setTour] = useState(false);
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const frame = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setPlaying(!motion.matches);
    sync();
    motion.addEventListener("change", sync);
    return () => motion.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (tour || !playing || !frame.current) return;
    let visible = false;
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; });
    observer.observe(frame.current);
    const timer = window.setInterval(() => {
      if (visible && !document.hidden) setCurrent((i) => (i + 1) % steps.length);
    }, 6500);
    return () => {
      observer.disconnect();
      window.clearInterval(timer);
    };
  }, [tour, playing]);

  return (
    <div ref={frame} className={s.example}>
      <div id="hero-demo" className={s.stage}>
        {tour && <HeroTour />}
        <div className={s.frame} aria-hidden={tour} inert={tour}>
          <div className={s.chrome}>
            <span className={s.project}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
                <path d="M1.5 4A1.5 1.5 0 0 1 3 2.5h3l2 2h5A1.5 1.5 0 0 1 14.5 6v6a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12Z"/>
              </svg>
              {loginFix.project}
            </span>
            <span>Example</span>
            <button type="button" aria-label={playing ? "Pause handoff" : "Play handoff"} onClick={() => setPlaying(!playing)}>
              <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                <path d={playing ? "M2 1h3v10H2zM7 1h3v10H7z" : "M2 1l9 5-9 5Z"} />
              </svg>
              {playing ? "Pause" : "Play"}
            </button>
          </div>
          <div className={s.route} role="group" aria-label="Choose a session">
            {AGENT_GLYPHS.map(({ name, d }, i) => (
              <button key={name} type="button" aria-pressed={current === i} aria-controls="handoff-session"
                onClick={() => { setPlaying(false); setCurrent(i); }}>
                <svg width="21" height="21" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>
                {name}
              </button>
            ))}
          </div>
          <div className={s.content}>
            <div id="handoff-session" className={s.session} aria-live={playing ? "off" : "polite"} aria-atomic="true">
              {steps.map(({ time, title, detail }, i) => (
                <div key={time} aria-hidden={current !== i}>
                  <div className={s.title}><strong>{title}</strong><span className="mono">{time}</span></div>
                  <p>{detail}</p>
                </div>
              ))}
            </div>
            <div className={s.record} data-step={current}>
              <div className={s.label}><i aria-hidden="true" />Project memory</div>
              <p>{loginFix.decision}</p>
              <dl>
                <div><dt>File</dt><dd><code>{loginFix.file}</code></dd></div>
                <div><dt>Test</dt><dd><code>{loginFix.test}</code></dd></div>
              </dl>
            </div>
          </div>
        </div>
      </div>
      <div className={s.views} role="group" aria-label="Product demo">
        <button type="button" aria-pressed={!tour} aria-controls="hero-demo" onClick={() => setTour(false)}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
            <path d="M1 5h13m-3-3 3 3-3 3M15 11H2m3-3-3 3 3 3"/>
          </svg>
          Agent handoff
        </button>
        <button type="button" aria-pressed={tour} aria-controls="hero-demo" onClick={() => setTour(true)}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
            <rect x="1" y="2.5" width="14" height="11" rx="2"/><path d="M6.5 6v4L10 8Z" fill="currentColor"/>
          </svg>
          Viewer tour
        </button>
      </div>
    </div>
  );
}
