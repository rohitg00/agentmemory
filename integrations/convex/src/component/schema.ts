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
    messages: v.array(vMessage),
    session: v.optional(v.string()),
    summary: v.optional(v.string()),
    requestId: v.optional(v.string()),
    replaces: v.optional(v.id("memories")),
    replacesRemoteId: v.optional(v.string()),
    remoteId: v.optional(v.string()),
    // Sends started in the current phase. Drives backoff and the attempt limit.
    attempts: v.number(),
    // Number of the latest send, across phases. Results and stall checks of an
    // older send are told apart by it.
    send: v.number(),
    // The latest send whose result was recorded. A send above it is in flight.
    answered: v.number(),
    // A save may have reached the server without its answer reaching us.
    uncertain: v.boolean(),
    error: v.optional(v.string()),
    savedAt: v.optional(v.number()),
  })
    .index("by_scope", ["scope"])
    .index("by_scope_status", ["scope", "status"])
    .index("by_scope_request", ["scope", "requestId"])
    .index("by_scope_session", ["scope", "session"])
    .index("by_scope_remote", ["scope", "remoteId"]),

  // One row while a namespace is being emptied. Adds are refused until it goes.
  sweeps: defineTable({ scope: v.string() }).index("by_scope", ["scope"]),
});
