import { ImageResponse } from "next/og";
import { MARK, OG_LIMITS, OG_SIZE, cleanText } from "./og-card";
import { OG_HORIZON } from "./og-horizon";

const ink = "#f4f2ec";
const orange = "#ff7a17";

function titleSize(title: string) {
  if (title.length > 52) return 50;
  if (title.length > 39) return 63;
  if (title.length > 22) return 76;
  return 86;
}

export function renderSiteCard(
  card: { title: string; eyebrow?: string },
  headers: Record<string, string> = {},
) {
  const title = cleanText(card.title, OG_LIMITS.title) || "AgentMemory";
  const label = cleanText(card.eyebrow, OG_LIMITS.eyebrow);
  // The renderer can split product names when word breaking and balanced wrapping are both enabled.
  const longWord = /\S{16}/u.test(title);
  const size = longWord ? 44 : titleSize(title);

  return new ImageResponse(
    <div style={{ ...OG_SIZE, display: "flex", flexDirection: "column", padding: "52px 64px", background: "#181917", color: ink }}>
      <img src={OG_HORIZON} {...OG_SIZE} alt="" style={{ position: "absolute", top: 0, left: 0 }} />
      <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
        <img src={MARK} width={54} height={54} alt="" />
        <span style={{ fontSize: 41, letterSpacing: -1, WebkitTextStroke: `1.2px ${ink}` }}>agentmemory</span>
        <span style={{ marginLeft: "auto", fontSize: 24, color: "#c5c3bc" }}>agent-memory.dev</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", width: 690, height: 350, gap: 22 }}>
        {label && (
          <div style={{ display: "flex", alignItems: "center", gap: 13, fontSize: 24, color: orange, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            <div style={{ width: 11, height: 11, background: orange }} />
            {label}
          </div>
        )}
        <div style={{
          display: "flex", fontSize: size, letterSpacing: -0.031 * size, lineHeight: 1.07,
          WebkitTextStroke: `${size * .026}px ${ink}`, textWrap: "balance",
          wordBreak: longWord ? "break-word" : "normal",
        }}>
          {title}
        </div>
      </div>
    </div>,
    { ...OG_SIZE, headers },
  );
}
