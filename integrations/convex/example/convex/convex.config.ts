import { defineApp } from "convex/server";
import { v } from "convex/values";
import agentmemory from "@agentmemory/convex/convex.config.js";

const app = defineApp({
  env: {
    AGENTMEMORY_URL: v.optional(v.string()),
    AGENTMEMORY_WORKSPACE_TOKEN: v.optional(v.string()),
  },
});

// Passed by reference, so rotating the token takes effect without a redeploy.
app.use(agentmemory, {
  env: {
    AGENTMEMORY_URL: app.env.AGENTMEMORY_URL,
    AGENTMEMORY_WORKSPACE_TOKEN: app.env.AGENTMEMORY_WORKSPACE_TOKEN,
  },
});

export default app;
