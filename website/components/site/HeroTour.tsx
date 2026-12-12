"use client";

import { useEffect, useRef, useState } from "react";
import { VIEWER } from "@/lib/rest";
import s from "./HeroTour.module.css";

export function HeroTour() {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [ready, setReady] = useState(false);
  const [still, setStill] = useState(false);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => {
      setStill(query.matches);
      if (query.matches) video.pause();
      else void video.play().catch(() => {});
    };
    const sync = () => setPlaying(!video.paused);
    setReady(true);
    apply();
    video.addEventListener("play", sync);
    video.addEventListener("pause", sync);
    query.addEventListener("change", apply);
    return () => {
      video.removeEventListener("play", sync);
      video.removeEventListener("pause", sync);
      query.removeEventListener("change", apply);
    };
  }, []);

  const toggle = () => {
    const video = ref.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  };

  return (
    <figure className={s.tour}>
      <div className={s.frame}>
        <div className={s.chrome}>
          <div className={s.dots} aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <span className={s.address}>localhost:3113</span>
          <span className={s.recording}>Recorded tour</span>
          {ready && !still && (
            <button type="button" className={s.toggle} onClick={toggle}>
              {playing ? "Pause" : "Play"}
            </button>
          )}
          <a href={VIEWER.video} className={s.expand} target="_blank" rel="noreferrer"
            aria-label="Open the recorded tour in a new tab" onClick={() => ref.current?.pause()}>
            <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.4" fill="none"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 2h5v5m0-5L7 9m-1-6H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3" />
            </svg>
          </a>
        </div>
        <video
          ref={ref}
          className={s.shot}
          src={VIEWER.video}
          poster={VIEWER.poster}
          width={VIEWER.width}
          height={VIEWER.height}
          aria-label={VIEWER.alt}
          muted
          loop
          playsInline
          controls={!ready || still}
          preload="metadata"
        />
      </div>
      <figcaption className={s.caption}>
        <span className={s.title}>Explore the local viewer</span>
        <ul className={`mono ${s.features}`} aria-label="Viewer features">
          {VIEWER.features.map((feature) => (
            <li key={feature}>{feature}</li>
          ))}
        </ul>
      </figcaption>
    </figure>
  );
}
