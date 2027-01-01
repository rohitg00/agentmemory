"use client";

import { useEffect } from "react";
import { catalogTools } from "@/lib/catalog-tools";

type CatalogTool = (typeof catalogTools)[number];
const agentId = catalogTools[1].inputSchema.properties.id;
const validId = new RegExp(agentId.pattern);
type WebMcpHost = {
  modelContext?: {
    registerTool(
      tool: CatalogTool & { execute(input: Record<string, unknown>): Promise<unknown> },
      options: { signal: AbortSignal },
    ): void | Promise<void>;
    unregisterTool?(name: string): void;
  };
};

function failure(text: string) {
  return { isError: true, content: [{ type: "text", text }] };
}

async function execute(name: CatalogTool["name"], input: Record<string, unknown>, signal: AbortSignal) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return failure("Expected an object.");
  const keys = Object.keys(input);
  let path = "/api/agents";
  if (name === "get_agent_setup") {
    const { id } = input;
    if (keys.length !== 1 || keys[0] !== "id" || typeof id !== "string" || id.length > agentId.maxLength || !validId.test(id)) {
      return failure("Provide one agent ID from list_agents.");
    }
    path += `/${encodeURIComponent(id)}`;
  } else if (keys.length) {
    return failure("list_agents takes no arguments.");
  }

  try {
    const response = await fetch(new URL(path, window.location.origin), {
      method: "GET",
      headers: { Accept: "application/json" },
      mode: "same-origin",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if (name === "get_agent_setup" && response.status === 404) {
      return failure("Unknown agent. Check list_agents for valid IDs.");
    }
    if (response.ok && /^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
      return { content: [{ type: "text", text: JSON.stringify(await response.json()) }] };
    }
  } catch {
    // Keep network errors and non-JSON responses out of tool results.
  }
  return failure("The agent catalog is unavailable.");
}

export function WebMcp() {
  useEffect(() => {
    const current = (document as WebMcpHost).modelContext;
    const context = typeof current?.registerTool === "function" ? current : (navigator as WebMcpHost).modelContext;
    if (typeof context?.registerTool !== "function") return;

    const controller = new AbortController();
    const registered: string[] = [];
    const unregister = (name: string) => {
      try {
        context.unregisterTool?.(name);
      } catch {
        // Some implementations also unregister on abort.
      }
    };
    const register = async (tool: CatalogTool) => {
      try {
        const pending = context.registerTool({
          ...tool,
          execute: (input) => execute(tool.name, input, controller.signal),
        }, { signal: controller.signal });
        if (pending) await pending;
        if (controller.signal.aborted) unregister(tool.name);
        else registered.push(tool.name);
      } catch {
        // Another script may already own this tool name.
      }
    };
    for (const tool of catalogTools) void register(tool);
    return () => {
      controller.abort();
      registered.forEach(unregister);
    };
  }, []);

  return null;
}
