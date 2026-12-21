import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { vMessage } from "./validators.js";

export default defineSchema({
  memories: defineTable({
    // One string for the private or team scope and the namespace, so every
    // index starts with the security boundary.
    scope: v.string(),
    namespace: v.string(),
    team: v.optional(v.string()),
    // "deleting" and "deleteFailed" rows are hidden from the app. They stay
    // until the server confirms it forgot the record.
    status: v.union(
      v.literal("pending"),
      v.literal("saved"),
      v.literal("failed"),
      v.literal("deleting"),
      v.literal("deleteFailed"),
    ),
    // The text lives in its own table. Lists, counts and sweeps then read
    // small rows, however long the memories are.
    payload: v.id("payloads"),
    // Size of the text in bytes. Bounds how much text one function reads.
    bytes: v.number(),
    // The place in a list: the creation time, then the document ID. Two
    // documents never share it, so an index on it reads a page exactly.
    order: v.string(),
    session: v.optional(v.string()),
    requestId: v.optional(v.string()),
    replaces: v.optional(v.id("memories")),
    remoteId: v.optional(v.string()),
    // Deliveries queued in the current phase. Drives backoff and the attempt limit.
    attempts: v.number(),
    // Number of the latest delivery queued, across phases. An older delivery,
    // its result and its check are told apart by it.
    queued: v.number(),
    // The latest delivery whose result was recorded.
    answered: v.number(),
    // A save may have reached the server without its answer reaching us.
    uncertain: v.boolean(),
    error: v.optional(v.string()),
    savedAt: v.optional(v.number()),
  })
    .index("by_scope_status", ["scope", "status", "order"])
    .index("by_scope_session_status", ["scope", "session", "status", "order"])
    .index("by_scope_request", ["scope", "requestId"])
    .index("by_scope_remote", ["scope", "remoteId", "status"])
    .index("by_replaces", ["replaces"]),

  payloads: defineTable({ messages: v.array(vMessage), summary: v.optional(v.string()) }),

  // Request IDs of documents that are gone. A replay of such a request finds
  // the old document ID here and adds nothing.
  receipts: defineTable({ scope: v.string(), requestId: v.string(), documentId: v.string() }).index(
    "by_scope_request",
    ["scope", "requestId"],
  ),

  // Server records that were forgotten a moment ago. Recall drops a passage of
  // one that a search, already under way, still returns.
  // A row without an ID stands for a record whose ID was never learned.
  forgotten: defineTable({ scope: v.string(), remoteId: v.optional(v.string()) }).index("by_scope_remote", [
    "scope",
    "remoteId",
  ]),

  // One row from the request to empty a namespace until the server has
  // confirmed every delete. Adds are refused while it exists.
  purges: defineTable({
    scope: v.string(),
    // The sweep has passed every document of the namespace.
    swept: v.boolean(),
  }).index("by_scope", ["scope"]),
});
