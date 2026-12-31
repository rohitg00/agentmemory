import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { GOOGLE_SITE_VERIFICATION, GOOGLE_TAG } from "@/lib/analytics";
import { SITE_ICON, SITE_URL } from "@/lib/site";
import { SITE_DESCRIPTION as description, SITE_TITLE, homeOpenGraph } from "@/lib/seo";

const sans = Geist({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const mono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: SITE_TITLE,
    template: "%s · agentmemory",
  },
  description,
  alternates: { canonical: "/" },
  icons: {
    icon: [{ url: SITE_ICON, type: "image/svg+xml" }],
    apple: SITE_ICON,
  },
  openGraph: homeOpenGraph(),
  twitter: {
    card: "summary_large_image",
    title: SITE_TITLE,
    description,
  },
  verification: GOOGLE_SITE_VERIFICATION ? { google: GOOGLE_SITE_VERIFICATION } : undefined,
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#faf9f6" },
    { media: "(prefers-color-scheme: dark)", color: "#181917" },
  ],
  width: "device-width",
  initialScale: 1,
};

const themeScript = `document.documentElement.classList.add("js");try{var t=localStorage.getItem("am-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        {GOOGLE_TAG ? (
          <>
            <script async src={GOOGLE_TAG.src} />
            <script dangerouslySetInnerHTML={{ __html: GOOGLE_TAG.init }} />
          </>
        ) : null}
        <link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt" />
        <link rel="api-catalog" href="/.well-known/api-catalog" />
        <link rel="service-desc" href="/api/openapi.json" type="application/json" />
        <link rel="ai-catalog" href="/.well-known/ai-catalog.json" />
      </head>
      <body id="page-start">{children}</body>
    </html>
  );
}
