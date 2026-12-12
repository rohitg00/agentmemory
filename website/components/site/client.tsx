"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Some browsers deny async clipboard access but allow a focused copy.
  }

  if (!document.hasFocus() || !document.execCommand) return false;
  const active = document.activeElement;
  const input = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null;
  const start = input?.selectionStart;
  const end = input?.selectionEnd;
  const direction = input?.selectionDirection;
  const selection = document.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
    : [];
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.activeElement === field && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    if (active instanceof HTMLElement) active.focus({ preventScroll: true });
    selection?.removeAllRanges();
    for (const range of ranges) selection?.addRange(range);
    if (input && start != null && end != null) input.setSelectionRange(start, end, direction ?? undefined);
  }
}

export function CopyButton({
  text,
  label,
  className,
  children,
  labels,
}: {
  text: string;
  label: string;
  className?: string;
  children?: ReactNode;
  labels?: { idle: string; done: string };
}) {
  const [status, setStatus] = useState<"idle" | "done" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedback = { idle: "copy", done: "copied", failed: labels ? "Copy failed" : "failed", ...labels };
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return (
    <button
      type="button"
      className={className}
      aria-label={label}
      data-copied={status === "done" || undefined}
      onClick={async () => {
        const copied = await copyText(text);
        setStatus(copied ? "done" : "failed");
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setStatus("idle"), 1600);
      }}
    >
      {children}
      <span className={labels ? "copy-label" : "copy-state mono"} aria-live="polite">
        <span key={status} className="copy-swap">
          {feedback[status]}
        </span>
      </span>
    </button>
  );
}

export function CopyAndOpenLink({
  text,
  href,
  className,
  noteClassName,
  note,
  children,
}: {
  text: string;
  href: string;
  className?: string;
  noteClassName?: string;
  note: string;
  children: ReactNode;
}) {
  const [feedback, setFeedback] = useState("");
  return (
    <>
      <a
        className={className}
        href={href}
        target="_blank"
        rel="noreferrer"
        title="Copies the prompt, then opens the assistant"
        onClick={async () => {
          setFeedback(await copyText(text) ? note : "Prompt copy failed.");
        }}
      >
        {children}
      </a>
      <span className={noteClassName} aria-live="polite">
        {feedback}
      </span>
    </>
  );
}

export function Reveal({
  children,
  delay = 0,
  as: Tag = "div",
  className,
}: {
  children: ReactNode;
  delay?: number;
  as?: "div" | "li" | "section" | "article";
  className?: string;
}) {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            el.classList.add("is-in");
            io.disconnect();
          }
        }
      },
      { rootMargin: "0px 0px -4% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const style = { "--d": `${delay}ms` } as CSSProperties;
  return (
    <Tag ref={ref as never} className={`reveal${className ? ` ${className}` : ""}`} style={style}>
      {children}
    </Tag>
  );
}

const darkScheme = "(prefers-color-scheme: dark)";

function subscribeToTheme(sync: () => void) {
  const system = window.matchMedia(darkScheme);
  system.addEventListener("change", sync);
  window.addEventListener("am-theme", sync);
  return () => {
    system.removeEventListener("change", sync);
    window.removeEventListener("am-theme", sync);
  };
}

function siteTheme(): "light" | "dark" {
  const theme = document.documentElement.dataset.theme;
  if (theme === "light" || theme === "dark") return theme;
  return window.matchMedia(darkScheme).matches ? "dark" : "light";
}

export function useSiteTheme() {
  return useSyncExternalStore(subscribeToTheme, siteTheme, () => "light" as const);
}

export function ThemeToggle({ className }: { className?: string }) {
  const theme = useSiteTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      className={className}
      aria-label={`Switch to ${next} theme`}
      onClick={() => {
        document.documentElement.dataset.theme = next;
        try {
          localStorage.setItem("am-theme", next);
        } catch {}
        window.dispatchEvent(new Event("am-theme"));
      }}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 1.75a6.25 6.25 0 0 1 0 12.5Z" fill="currentColor" />
      </svg>
    </button>
  );
}

export function HomeLink({ children, className, label }: { children: ReactNode; className?: string; label: string }) {
  return (
    <Link
      href="/"
      className={className}
      aria-label={label}
      onClick={(event) => {
        if (window.location.pathname !== "/" || event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        if (window.location.hash) window.history.replaceState(null, "", "/");
        window.scrollTo({ top: 0 });
      }}
    >
      {children}
    </Link>
  );
}

export function TocSpy() {
  useEffect(() => {
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-toc] a[href^="#"]'));
    const targets = links
      .map((link) => document.getElementById(decodeURIComponent(link.hash.slice(1))))
      .filter((el): el is HTMLElement => el !== null);
    if (!targets.length) return;
    const mark = () => {
      const line = window.innerHeight * 0.25;
      let current = targets[0];
      for (const target of targets) {
        if (target.getBoundingClientRect().top <= line) current = target;
      }
      for (const link of links) {
        if (link.hash === `#${current.id}`) link.setAttribute("aria-current", "location");
        else link.removeAttribute("aria-current");
      }
    };
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        mark();
      });
    };
    mark();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, []);
  return null;
}
