"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import s from "./Nav.module.css";

const descriptions: Record<string, string> = {
  "/agents": "Connect an agent",
  "/use-cases": "Try a handoff",
  "/how-it-works": "Follow a memory",
  "/benchmarks": "Explore the results",
  "/vs": "Compare tools",
  "/research": "Read the studies",
  "/security": "Check data access",
  "/docs": "See the reference",
};

export function PrimaryNav({ links }: { links: { href: string; label: string }[] }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !nav.current?.contains(event.target)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setOpen(false);
      toggle.current?.focus();
    }
    const mobile = window.matchMedia("(max-width: 1020px)");
    const close = () => setOpen(false);
    mobile.addEventListener("change", close);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      mobile.removeEventListener("change", close);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <nav ref={nav} className={s.primary} aria-label="Primary">
      <button
        ref={toggle}
        className={s.toggle}
        type="button"
        aria-label={open ? "Close navigation" : "Open navigation"}
        aria-expanded={open}
        aria-controls="primary-links"
        onClick={() => setOpen(!open)}
      >
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <path
            d={open ? "M5 5L15 15M5 15L15 5" : "M3 6.5H17M3 13.5H17"}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      </button>
      <div id="primary-links" className={s.links}>
        {links.map(({ href, label }) => href === "/docs" ? (
          <a key={href} href={href} onClick={() => setOpen(false)}>
            {label}<span aria-hidden="true">↗</span><small>{descriptions[href]}</small>
          </a>
        ) : (
          <Link
            key={href}
            href={href}
            aria-current={href === pathname ? "page" : pathname.startsWith(href + "/") ? "location" : undefined}
            onClick={() => setOpen(false)}
          >
            {label}<small>{descriptions[href]}</small>
          </Link>
        ))}
      </div>
    </nav>
  );
}
