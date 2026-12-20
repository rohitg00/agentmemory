import type { NextConfig } from "next";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async redirects() {
    return [
      { source: "/logo.svg", destination: "/icon.svg", permanent: true },
      { source: "/agents/rovo-dev-cli", destination: "/agents/rovo-cli", permanent: true },
      { source: "/agents/rovo-dev-cli.md", destination: "/agents/rovo-cli.md", permanent: true },
      // Plain Next.js previews run without the documentation rewrites in vercel.json.
      {
        source: "/docs/:path*",
        has: [{ type: "host", value: "(?:localhost|127[.]0[.]0[.]1)" }],
        destination: "https://www.agent-memory.dev/docs/:path*",
        permanent: false,
      },
    ];
  },
  turbopack: {
    root: here,
  },
  images: {
    dangerouslyAllowSVG: true,
    contentDispositionType: "attachment",
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
    remotePatterns: [
      { protocol: "https", hostname: "github.com" },
      { protocol: "https", hostname: "avatars.githubusercontent.com" },
      { protocol: "https", hostname: "raw.githubusercontent.com" },
      { protocol: "https", hostname: "matthiasroder.com" },
      { protocol: "https", hostname: "aaif.io" },
      { protocol: "https", hostname: "trendshift.io" },
      { protocol: "https", hostname: "api.producthunt.com" },
      { protocol: "https", hostname: "svgl.app" },
      { protocol: "https", hostname: "www.factory.ai" },
      { protocol: "https", hostname: "kiro.dev" },
      { protocol: "https", hostname: "continue.dev" },
    ],
  },
};

export default config;
