import { defineComponent } from "convex/server";
import { v } from "convex/values";

export default defineComponent("agentmemory", {
  env: {
    // Optional so an app can deploy before its agentmemory server exists.
    AGENTMEMORY_URL: v.optional(v.string()),
    AGENTMEMORY_WORKSPACE_TOKEN: v.optional(v.string()),
  },
});
