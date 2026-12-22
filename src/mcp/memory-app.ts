import { readFileSync } from "node:fs";

const uri = "ui://agentmemory/memory-explorer.html";
const mimeType = "text/html;profile=mcp-app";
const tools = new Set(["memory_recall", "memory_smart_search", "memory_sessions", "memory_timeline"]);
const asset = new URL(import.meta.url.endsWith(".ts") ? "../../dist/memory-explorer.html" : "./memory-explorer.html", import.meta.url);

export const memoryApp = {
  uri, name: "Memory explorer", mimeType,
  _meta: { ui: { availableDisplayModes: ["inline", "fullscreen"], csp: { connectDomains: [], resourceDomains: [] } } },
};

let html: string | undefined;
export function readMemoryApp() {
  html ??= readFileSync(asset, "utf8");
  return { contents: [{ ...memoryApp, text: html }] };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function supportsMemoryApp(capabilities: unknown): boolean {
  if (!record(capabilities) || !record(capabilities.extensions)) return false;
  const ui = capabilities.extensions["io.modelcontextprotocol/ui"];
  return record(ui) && Array.isArray(ui.mimeTypes) && ui.mimeTypes.includes(mimeType);
}

const view = {
  type: "string",
  enum: ["auto", "list", "timeline", "compare"],
  description: "Optional display hint. Use compare for alternatives, timeline for changes over time. Does not change the search.",
};

export function withMemoryApp(tool: unknown, supportsView: boolean): unknown {
  if (!record(tool) || typeof tool.name !== "string" || !tools.has(tool.name)) return tool;
  const meta = record(tool._meta) ? tool._meta : {};
  const ui = record(meta.ui) ? meta.ui : {};
  const schema = tool.inputSchema;
  const search = tool.name === "memory_recall" || tool.name === "memory_smart_search";
  // Some hosts discover apps from tool metadata without negotiating the extension.
  // Only change the model's argument schema for clients that explicitly opt in.
  return {
    ...tool,
    _meta: { ...meta, ui: { ...ui, resourceUri: uri } },
    ...(supportsView && search && record(schema) && record(schema.properties) && {
      inputSchema: { ...schema, properties: { view, ...schema.properties } },
    }),
  };
}
