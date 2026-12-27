const BOOTSTRAP = "window.dataLayer = window.dataLayer || [];function gtag(){dataLayer.push(arguments);}gtag('js', new Date());";

// Google gives two snippets. A container (GTM-) loads gtm.js and takes no config call.
// A Google tag or measurement ID (GT-, G-) loads gtag/js and is configured by its ID.
export function googleTag(value, vercelEnv) {
  const id = value?.trim();
  if (!id) return undefined;
  // The ID is written into a script URL and an inline script, so only a tag ID passes.
  // A wrong value stops the build: dropping it would leave analytics off with no sign.
  if (!/^(GTM|GT|G)-[A-Z0-9]+$/.test(id)) {
    throw new Error(`NEXT_PUBLIC_GOOGLE_TAG_ID is "${id}". Expected a Google tag ID such as GTM-XXXXXXXX or G-XXXXXXXXXX.`);
  }
  // Vercel previews stay out of the production property even when they inherit the variable.
  if (vercelEnv && vercelEnv !== "production") return undefined;
  const container = id.startsWith("GTM-");
  return {
    src: `https://www.googletagmanager.com/${container ? "gtm.js" : "gtag/js"}?id=${id}`,
    init: container ? BOOTSTRAP : `${BOOTSTRAP}gtag('config', '${id}');`,
  };
}
