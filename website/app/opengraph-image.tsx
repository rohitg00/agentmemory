import { getProjectMeta } from "@/lib/meta";
import { OG_SIZE, renderOgCard } from "@/lib/og-card";

export const alt = "agentmemory: memory that outlives the session";
export const size = OG_SIZE;
export const contentType = "image/png";

export default function Image() {
  return renderOgCard({
    eyebrow: "Persistent memory for AI coding agents",
    title: "Memory that outlives the session.",
    description: "Capture, store, and recall what your coding agents learn.",
    footer: "agent-memory.dev",
    version: getProjectMeta().version,
  });
}
