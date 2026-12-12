import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { SITE_ICON, SITE_URL } from "@/lib/site";
import { SITE_DESCRIPTION as description, homeOpenGraph } from "@/lib/seo";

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
    default: "agentmemory: persistent memory for AI coding agents",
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
    title: "agentmemory",
    description,
  },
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
        <link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt" />
        <link rel="api-catalog" href="/.well-known/api-catalog" />
      </head>
      <body>{children}</body>
    </html>
  );
}
