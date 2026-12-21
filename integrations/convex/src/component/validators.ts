import { v, type Infer } from "convex/values";

export const vMessage = v.object({
  role: v.string(),
  content: v.string(),
  timestamp: v.optional(v.number()),
});
export type Message = Infer<typeof vMessage>;

export const vStatus = v.union(v.literal("pending"), v.literal("saved"), v.literal("failed"));
export type Status = Infer<typeof vStatus>;

export const vDocument = v.object({
  documentId: v.string(),
  namespace: v.string(),
  status: vStatus,
  messages: v.array(vMessage),
  session: v.optional(v.string()),
  summary: v.optional(v.string()),
  remoteId: v.optional(v.string()),
  error: v.optional(v.string()),
  attempts: v.number(),
  createdAt: v.number(),
  savedAt: v.optional(v.number()),
});
export type Document = Infer<typeof vDocument>;

const passage = {
  id: v.string(),
  sourceId: v.string(),
  // The component document that produced the passage. Null when another client
  // of the same agentmemory project saved it.
  documentId: v.union(v.string(), v.null()),
  session: v.string(),
  author: v.string(),
  role: v.string(),
  message: v.number(),
  start: v.number(),
  end: v.number(),
  content: v.string(),
  date: v.optional(v.string()),
  summary: v.optional(v.string()),
};

export const vPassage = v.object(passage);
export type Passage = Infer<typeof vPassage>;

export const vSearchResult = v.object({
  ...passage,
  score: v.number(),
  relation: v.optional(v.union(v.literal("reference"), v.literal("neighbor"))),
  via: v.optional(v.string()),
});
export type SearchResult = Infer<typeof vSearchResult>;

export const vWindow = v.object({
  anchor: v.string(),
  passages: v.array(vPassage),
  hasBefore: v.boolean(),
  hasAfter: v.boolean(),
});
export type Window = Infer<typeof vWindow>;

export const vDeletionStatus = v.object({
  state: v.union(v.literal("idle"), v.literal("deleting"), v.literal("failed")),
  pending: v.number(),
  failed: v.number(),
});
export type DeletionStatus = Infer<typeof vDeletionStatus>;

export const vCheck = v.object({
  ok: v.boolean(),
  status: v.union(v.number(), v.null()),
  message: v.string(),
});
export type Check = Infer<typeof vCheck>;
