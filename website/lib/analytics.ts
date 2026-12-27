import { googleTag } from "./google-tag.mjs";

// Both values are optional. A build without them loads nothing from Google,
// so forks and preview deployments stay out of the production property.
export const GOOGLE_TAG = googleTag(process.env.NEXT_PUBLIC_GOOGLE_TAG_ID, process.env.VERCEL_ENV);

export const GOOGLE_SITE_VERIFICATION = process.env.GOOGLE_SITE_VERIFICATION?.trim() || undefined;
