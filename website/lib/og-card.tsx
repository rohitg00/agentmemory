import { ImageResponse } from "next/og";
import { OG_ART } from "./og-art";

export const OG_SIZE = { width: 1200, height: 630 };

export const OG_LIMITS = { eyebrow: 40, title: 72, description: 120 } as const;

export const OG_CACHE_CONTROL = "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400";

const INK = "#f2f2f2";
const MUTED = "#8f8f8f";
const ACCENT = "#ff7a17";
const ART = `data:image/svg+xml;base64,${Buffer.from(OG_ART).toString("base64")}`;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

export interface OgCard {
  eyebrow: string;
  title: string;
  description?: string;
  footer: string;
  version: string;
}

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const chars = Array.from(value.replace(UNSAFE, " ").replace(/\s+/g, " ").trim());
  if (chars.length <= max) return chars.join("");
  const cut = chars.slice(0, max - 1).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
}

function titleSize(title: string): number {
  if (title.length <= 24) return 76;
  if (title.length <= 44) return 64;
  return 52;
}

function Mark() {
  return (
    <svg width="40" height="40" viewBox="0 0 40 40">
      <rect x="2" y="6" width="36" height="5" rx="2.5" fill={ACCENT} />
      <rect x="2" y="15" width="36" height="5" rx="2.5" fill={INK} opacity="0.62" />
      <rect x="2" y="24" width="36" height="5" rx="2.5" fill={INK} opacity="0.4" />
      <rect x="2" y="33" width="36" height="5" rx="2.5" fill={INK} opacity="0.22" />
    </svg>
  );
}

export function renderOgCard(card: OgCard, headers: Record<string, string> = {}): ImageResponse {
  const eyebrow = cleanText(card.eyebrow, OG_LIMITS.eyebrow);
  const title = cleanText(card.title, OG_LIMITS.title) || "agentmemory";
  const description = cleanText(card.description, OG_LIMITS.description);
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", background: "#0a0a0a", color: INK }}>
        <img src={ART} width={1200} height={630} alt="" style={{ position: "absolute", top: 0, left: 0 }} />
        <div style={{ display: "flex", flexDirection: "column", width: 700, height: "100%", padding: "64px 0 56px 72px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            <Mark />
            <div style={{ display: "flex", fontSize: 34, fontWeight: 600, letterSpacing: -0.5 }}>agentmemory</div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", marginTop: "auto", marginBottom: "auto" }}>
            {eyebrow ? (
              <div style={{ display: "flex", fontSize: 20, color: ACCENT, letterSpacing: 2.5, whiteSpace: "nowrap", textTransform: "uppercase", fontFamily: "monospace" }}>
                {eyebrow}
              </div>
            ) : null}
            <div style={{ display: "flex", marginTop: 22, fontSize: titleSize(title), fontWeight: 700, lineHeight: 1.08, letterSpacing: -2, maxWidth: 620 }}>
              {title}
            </div>
            {description ? (
              <div style={{ display: "flex", marginTop: 22, fontSize: 26, lineHeight: 1.35, color: MUTED, maxWidth: 600 }}>{description}</div>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 24, fontSize: 22, color: MUTED, fontFamily: "monospace" }}>
            <span>{cleanText(card.footer, 60)}</span>
            <span>v{cleanText(card.version, 20)}</span>
          </div>
        </div>
      </div>
    ),
    { ...OG_SIZE, headers },
  );
}
