// Both values are optional. A build without them loads nothing from Google,
// so forks and preview deployments stay out of the production property.
const tagId = process.env.NEXT_PUBLIC_GOOGLE_TAG_ID?.trim();

// The ID is written into a script URL, so only a Google tag container ID passes.
export const GOOGLE_TAG_ID = tagId && /^GTM-[A-Z0-9]+$/.test(tagId) ? tagId : undefined;

export const GOOGLE_SITE_VERIFICATION = process.env.GOOGLE_SITE_VERIFICATION?.trim() || undefined;
