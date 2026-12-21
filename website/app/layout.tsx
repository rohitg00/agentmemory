import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { GOOGLE_SITE_VERIFICATION, GOOGLE_TAG_ID } from "@/lib/analytics";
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

// The snippet Google Analytics gives for the container, unchanged apart from the ID.
const googleTagScript = "window.dataLayer = window.dataLayer || [];function gtag(){dataLayer.push(arguments);}gtag('js', new Date());";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        {GOOGLE_TAG_ID ? (
          <>
            <script async src={`https://www.googletagmanager.com/gtm.js?id=${GOOGLE_TAG_ID}`} />
            <script dangerouslySetInnerHTML={{ __html: googleTagScript }} />
          </>
        ) : null}
        <link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt" />
        <link rel="api-catalog" href="/.well-known/api-catalog" />
      </head>
      <body id="page-start">{children}</body>
    </html>
  );
}
