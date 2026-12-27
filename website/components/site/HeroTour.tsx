"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { VIEWER } from "@/lib/rest";
import { useSiteTheme } from "./client";
import s from "./HeroTour.module.css";

export function HeroTour() {
  const theme = useSiteTheme();
  const recording = theme && VIEWER.recordings[theme];
  const ref = useRef<HTMLVideoElement>(null);
  const playback = useRef<{ time: number; playing: boolean } | null>(null);
  const [still, setStill] = useState(false);
  const [playing, setPlaying] = useState(false);

  useLayoutEffect(() => {
    const video = ref.current;
    if (!video) return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = (play: boolean) => {
      setStill(query.matches);
      if (!play) return video.pause();
      void video.play().catch(() => {
        if (ref.current === video && video.paused) setPlaying(false);
      });
    };
    const onChange = () => apply(!query.matches);
    apply(playback.current?.playing ?? !query.matches);
    query.addEventListener("change", onChange);
    return () => {
      query.removeEventListener("change", onChange);
      playback.current = {
        time: video.readyState ? video.currentTime : playback.current?.time ?? 0,
        playing: !video.paused,
      };
    };
  }, [theme]);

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
          {recording && !still && (
            <button type="button" className={s.toggle} onClick={toggle}>
              {playing ? "Pause" : "Play"}
            </button>
          )}
          {recording && (
            <a href={recording.video} className={s.expand} target="_blank" rel="noreferrer"
              aria-label="Open the recorded tour in a new tab" onClick={() => ref.current?.pause()}>
              <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.4" fill="none"
                strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M9 2h5v5m0-5L7 9m-1-6H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3" />
              </svg>
            </a>
          )}
        </div>
        {recording ? (
          <video
            key={theme}
            ref={ref}
            className={s.shot}
            src={recording.video}
            poster={recording.poster}
            width={VIEWER.width}
            height={VIEWER.height}
            aria-label={VIEWER.alt}
            muted
            loop
            playsInline
            controls={still}
            onLoadedMetadata={({ currentTarget }) => {
              if (playback.current?.time) currentTarget.currentTime = playback.current.time;
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            preload="metadata"
          />
        ) : (
          (["light", "dark"] as const).map((mode) => (
            <a key={mode} className={`${s.shot} theme-${mode}-only`} href={VIEWER.recordings[mode].video}
              aria-label={VIEWER.alt} style={{ backgroundImage: `url(${VIEWER.recordings[mode].poster})` }} />
          ))
        )}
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
