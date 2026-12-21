// Both values are optional. A build without them loads nothing from Google,
// so forks and preview deployments stay out of the production property.
const measurementId = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim();

// The ID is written into an inline script, so only a GA4 measurement ID passes.
export const GA_MEASUREMENT_ID = measurementId && /^G-[A-Z0-9]+$/.test(measurementId) ? measurementId : undefined;

export const GOOGLE_SITE_VERIFICATION = process.env.GOOGLE_SITE_VERIFICATION?.trim() || undefined;
