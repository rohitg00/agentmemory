"use client";

import { useEffect, useRef } from "react";

const STEP = 8;
const BANDS = 5;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

function hash(c: number, r: number) {
  const n = Math.sin(c * 127.1 + r * 311.7) * 43758.5453;
  return n - Math.floor(n);
}

function clamp(v: number) {
  return Math.min(1, Math.max(0, v));
}

function mix(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

export function TokenField({ className }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    const track = canvas?.closest<HTMLElement>("[data-step]");
    if (!canvas || !ctx || !track) return;

    const color = getComputedStyle(canvas).color;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    let width = 0;
    let height = 0;
    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const draw = (t: number) => {
      const p = still.matches ? 1 : Number(track.dataset.progress ?? 0);
      const cols = Math.floor(width / STEP);
      const rows = Math.floor(height / (STEP * 0.866));
      if (cols < 4 || rows < 4) return;
      const ordered = clamp((p - 0.42) / 0.14);
      const merged = clamp((p - 0.66) / 0.08);
      const recalled = clamp((p - 0.86) / 0.06);
      const phase = (t * 0.55) % 1;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = color;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const band = Math.min(BANDS - 1, Math.floor((c / cols) * BANDS));
          const arrived = clamp((p - (0.2 + band * 0.03)) / 0.03);
          const h1 = hash(c, r);
          const h2 = hash(c + 31, r + 17);
          const noise = h1 < 0.5 ? 0.35 + 0.65 * h2 : 0;
          const stripes = 0.5 + 0.5 * Math.sin(c * 0.55 - r * 0.35 + band * 1.7);
          let value = arrived * mix(noise, stripes, ordered);
          const dx = (c - cols / 2) / cols;
          const dy = (r - rows / 2) / rows;
          const inside = Math.abs(dx) < 0.2 && Math.abs(dy) < 0.3;
          if (inside) value = mix(value, 0.55 + 0.45 * h2, merged) * (1 - recalled * 0.15 * (0.5 + 0.5 * Math.sin(t * 4)));
          else {
            value *= 1 - 0.85 * merged;
            const ring = Math.max(0, 1 - Math.abs(Math.hypot(dx * 1.6, dy) - phase * 0.9) * 12) * recalled * 0.8;
            value = Math.max(value, ring);
          }
          value *= 0.85 + 0.15 * Math.sin(t * 2 + h1 * 6.283);
          const on = value > BAYER[(r % 4) * 4 + (c % 4)]! * 0.9;
          ctx.globalAlpha = on ? 0.3 + 0.7 * value * value : 0.07 + value * 0.2;
          const radius = STEP * (on ? 0.17 + 0.2 * value : 0.11);
          ctx.beginPath();
          ctx.arc((c + (r % 2 ? 0.5 : 0) + 0.3) * STEP, (r + 0.6) * STEP * 0.866, radius, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    };

    let frame = 0;
    let visible = false;
    let last = 0;
    const loop = (now: number) => {
      frame = 0;
      if (!visible || still.matches) return;
      if (now - last >= 33) {
        last = now;
        draw(now / 1000);
      }
      frame = requestAnimationFrame(loop);
    };
    const start = () => {
      if (!frame && visible && !still.matches) frame = requestAnimationFrame(loop);
    };
    const io = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      start();
    });
    const ro = new ResizeObserver(() => {
      resize();
      draw(performance.now() / 1000);
    });
    const onMotion = () => {
      draw(performance.now() / 1000);
      start();
    };
    resize();
    draw(performance.now() / 1000);
    io.observe(canvas);
    ro.observe(canvas);
    still.addEventListener("change", onMotion);
    return () => {
      io.disconnect();
      ro.disconnect();
      still.removeEventListener("change", onMotion);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return <canvas ref={ref} className={className} aria-hidden="true" />;
}
