import { SITE_URL } from "./site";

// Choose among deployment-owned hosts. Forwarded headers must never choose an issuer.
export function catalogOrigin(request: Request) {
  const host = request.headers.get("host")?.toLowerCase();
  if (!host) return;
  if (process.env.VERCEL_ENV === "preview") {
    if (host === process.env.VERCEL_URL || host === process.env.VERCEL_BRANCH_URL) return "https://" + host;
    return;
  }
  if ("https://" + host === SITE_URL) return SITE_URL;
  if (!process.env.VERCEL_ENV && /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)) {
    const url = new URL(request.url);
    if (url.port === host.split(":").at(-1)) return url.protocol + "//" + host;
  }
}
