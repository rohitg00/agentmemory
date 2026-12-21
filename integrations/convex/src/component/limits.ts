// Visible ASCII without spaces, so an auth subject such as "auth0|6520f1" fits.
export const NAMESPACE_PATTERN = /^[\x21-\x7E]{1,128}$/;
export const TEAM_PATTERN = /^[a-zA-Z0-9_.-]{1,128}$/;

// The server accepts 512 messages of 128,000 characters and 1 MiB per request.
// A batch is also stored in one Convex document, which holds 1 MiB.
export const MAX_MESSAGES = 512;
export const MAX_MESSAGE_LENGTH = 128_000;
export const MAX_BATCH_BYTES = 512 * 1024;
export const MAX_ROLE_LENGTH = 64;
export const MAX_SESSION_LENGTH = 256;
export const MAX_SUMMARY_LENGTH = 2048;
export const MAX_REQUEST_ID_LENGTH = 256;
export const MAX_TIMESTAMP = 8_640_000_000_000_000;

export const MAX_QUERY_LENGTH = 4096;
export const MAX_SEARCH_LIMIT = 100;
export const MAX_EXCLUDE = 100;
export const MAX_WINDOW = 10;
export const MAX_LIST_LIMIT = 100;
export const MAX_COUNT = 1000;

export const MAX_SAVE_ATTEMPTS = 5;
export const MAX_FORGET_ATTEMPTS = 8;
export const REQUEST_TIMEOUT_MS = 30_000;
// Longer than a request and the longest backoff together, so a send that is
// still unanswered after this long has lost its action.
export const STALL_AFTER_MS = 5 * 60_000;
export const SWEEP_BATCH = 50;

export function backoffMs(attempts: number): number {
  return Math.min(60_000, 5_000 * 2 ** Math.max(0, attempts - 1));
}
