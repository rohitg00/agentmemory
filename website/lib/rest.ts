import { getImageProps, type StaticImageData } from "next/image";
import darkPoster from "@/public/demo-poster.jpg";
import lightPoster from "@/public/demo-light-poster.jpg";

export const REST_CURL = `curl http://localhost:3111/agentmemory/smart-search \\
  -H "Authorization: Bearer <secret>" \\
  -H "Content-Type: application/json" \\
  -d '{"query": "auth refresh"}'`;

export const MCP_SETUP = "Merge this JSON at the root of your client’s configuration file. If mcpServers already exists, add only its agentmemory entry.";

export const MCP_JSON = `{
  "mcpServers": {
    "agentmemory": {
      "command": "npx",
      "args": ["-y", "@agentmemory/mcp"]
    }
  }
}`;

export const FEATURED_LOGOS: Record<string, { src: string; wide?: boolean }> = {
  OpenUK: { src: "/featured/openuk-logo.png", wide: true },
  AlphaSignal: { src: "https://avatars.githubusercontent.com/u/64016073?s=96&v=4" },
  "Agentic AI Foundation": { src: "/featured/aaif-logo.png", wide: true },
  Trendshift: { src: "https://trendshift.io/favicon.ico" },
  "Product Hunt": { src: "https://cdn.simpleicons.org/producthunt" },
};

function tourPoster(src: StaticImageData) {
  const { props } = getImageProps({ src, alt: "" });
  // The CSS preview and the video share the original-width (1x) image.
  return props.srcSet?.split(" ")[0] ?? props.src;
}

export const VIEWER = {
  features: ["Overview", "Memory search", "Crystals", "Knowledge graph"],
  recordings: {
    light: { video: "/demo-light.mp4", poster: tourPoster(lightPoster) },
    dark: { video: "/demo.mp4", poster: tourPoster(darkPoster) },
  },
  width: 1080,
  height: 610,
  alt: "Recorded tour of the AgentMemory viewer with sample project data",
};
