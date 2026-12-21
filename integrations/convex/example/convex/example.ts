import { v } from "convex/values";
import { AgentMemory, vDocument } from "@agentmemory/convex";
import { components } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";

const memory = new AgentMemory(components.agentmemory);

// These are internal so `npx convex run` can pass a namespace by hand. An app
// exports public functions instead and takes the namespace from the signed-in
// user on the server. See the README.

export const remember = internalMutation({
  args: { namespace: v.string(), content: v.string(), session: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => (await memory.add(ctx, args)).documentId,
});

export const list = internalQuery({
  args: { namespace: v.string() },
  returns: v.array(vDocument),
  handler: async (ctx, args) => await memory.list(ctx, args),
});

export const recall = internalAction({
  args: { namespace: v.string(), query: v.string() },
  handler: async (ctx, args) => await memory.search(ctx, args),
});

export const context = internalAction({
  args: { namespace: v.string(), query: v.string() },
  handler: async (ctx, args) => await memory.context(ctx, args),
});

export const forget = internalMutation({
  args: { namespace: v.string(), documentId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => await memory.remove(ctx, args),
});

export const forgetEverything = internalMutation({
  args: { namespace: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => await memory.deleteNamespace(ctx, args),
});

export const deletionStatus = internalQuery({
  args: { namespace: v.string() },
  handler: async (ctx, args) => await memory.deletionStatus(ctx, args),
});

export const check = internalAction({
  args: { namespace: v.string() },
  handler: async (ctx, args) => await memory.check(ctx, args),
});
