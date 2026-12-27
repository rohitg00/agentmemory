import { v } from "convex/values";
import {
  MAX_BATCH_BYTES,
  MAX_MESSAGE_LENGTH,
  MAX_MESSAGES,
  MAX_REQUEST_ID_LENGTH,
  MAX_ROLE_LENGTH,
  MAX_SESSION_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TIMESTAMP,
  NAMESPACE_PATTERN,
  TEAM_PATTERN,
} from "./limits.js";
import type { Message } from "./validators.js";

export const scopeArgs = { namespace: v.string(), team: v.optional(v.string()) };
export type Scope = { namespace: string; team?: string };

export function scopeKey({ namespace, team }: Scope): string {
  if (!NAMESPACE_PATTERN.test(namespace)) {
    throw new Error("Invalid namespace: use 1 to 128 visible ASCII characters without spaces.");
  }
  if (team === undefined) return "p:" + namespace;
  if (!TEAM_PATTERN.test(team)) {
    throw new Error("Invalid team: use 1 to 128 letters, digits, dots, underscores or hyphens.");
  }
  // A team name holds no colon, so the first one after "t:" ends it.
  return "t:" + team + ":" + namespace;
}

// The part of a workspace request that selects the server-side scope.
export function target({ namespace, team }: Scope) {
  return { project: namespace, ...(team !== undefined && { team }) };
}

export function assertText(label: string, value: string, max: number) {
  if (value.trim().length === 0) throw new Error(label + " is empty.");
  if (value.length > max) throw new Error(label + " is longer than " + max + " characters.");
}

// Returns the size of the batch in bytes.
export function assertMessages(messages: Message[]): number {
  if (messages.length === 0) throw new Error("A memory needs at least one message.");
  if (messages.length > MAX_MESSAGES) throw new Error("A memory holds at most " + MAX_MESSAGES + " messages.");
  for (const { role, content, timestamp } of messages) {
    assertText("A message role", role, MAX_ROLE_LENGTH);
    assertText("A message", content, MAX_MESSAGE_LENGTH);
    if (timestamp !== undefined && (!Number.isInteger(timestamp) || Math.abs(timestamp) > MAX_TIMESTAMP)) {
      throw new Error("A message timestamp must be a whole number of milliseconds.");
    }
  }
  const bytes = new TextEncoder().encode(JSON.stringify(messages)).length;
  if (bytes > MAX_BATCH_BYTES) throw new Error("A memory is limited to " + MAX_BATCH_BYTES + " bytes.");
  return bytes;
}

export function assertOptions(options: { session?: string; summary?: string; requestId?: string }) {
  if (options.session !== undefined) assertText("The session", options.session, MAX_SESSION_LENGTH);
  if (options.summary !== undefined) assertText("The summary", options.summary, MAX_SUMMARY_LENGTH);
  if (options.requestId !== undefined) assertText("The request ID", options.requestId, MAX_REQUEST_ID_LENGTH);
}
