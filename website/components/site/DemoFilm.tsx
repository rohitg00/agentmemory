"use client";

import { useRef, useState } from "react";
import s from "./DemoFilm.module.css";

const film = "https://github.com/rohitg00/agentmemory/releases/download/v0.9.37/AgentMemory.mp4";
const title = "Can Claude Code remember a fix Codex made eight days ago?";

function Player({ autoPlay = false, onError }: { autoPlay?: boolean; onError?: () => void }) {
  return (
    <video
      className={s.film}
      aria-label={title}
      controls
      controlsList="nodownload"
      playsInline
      preload="none"
      autoPlay={autoPlay}
      onError={onError}
    >
      {/* GitHub serves release assets as octet-stream. WebKit needs the explicit type. */}
      <source src={film} type="video/mp4" onError={onError} />
      <track kind="captions" label="English" srcLang="en" src="/demo-film.en.vtt" />
    </video>
  );
}

export function NoScriptFilm() {
  return (
    <noscript>
      <figure className={s.fallback} id="demo-film">
        <figcaption>Two agents. One memory. (0:47)</figcaption>
        <Player />
      </figure>
    </noscript>
  );
}

export function DemoFilm() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<"closed" | "open" | "error">("closed");

  return (
    <>
      <button
        className={s.watch}
        type="button"
        aria-haspopup="dialog"
        aria-label="Watch the demo, 47 seconds"
        title={title}
        onClick={() => {
          dialog.current?.showModal();
          setState("open");
        }}
      >
        <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="12" fill="var(--accent)" />
          <path d="M9 7.9a.8.8 0 0 1 1.2-.7l7 4.1a.8.8 0 0 1 0 1.4l-7 4.1a.8.8 0 0 1-1.2-.7Z" fill="#191916" />
        </svg>
        <span>Watch<span className={s.detail}> the demo</span></span>
        <span className={s.runtime}>0:47</span>
      </button>
      <noscript><a className={s.jump} href="#demo-film">Watch the demo (0:47)</a></noscript>
      <dialog
        ref={dialog}
        className={s.dialog}
        aria-label="AgentMemory demo"
        onClose={() => setState("closed")}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div className={s.bar}>
          <span>Two agents. One memory.</span>
          <button type="button" aria-label="Close video" onClick={() => dialog.current?.close()}>
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="m3 3 10 10M13 3 3 13" />
            </svg>
          </button>
        </div>
        {state === "open" && <Player autoPlay onError={() => setState("error")} />}
        {state === "error" && (
          <div className={s.error} role="alert">
            <span>The demo couldn’t load.</span>
            <button type="button" onClick={() => setState("open")}>Try again</button>
          </div>
        )}
      </dialog>
    </>
  );
}
