import { readFileSync } from "node:fs";
import { getAllTools } from "./tools-registry.js";

const uri = "ui://agentmemory/memory-explorer.html";
const mimeType = "text/html;profile=mcp-app";
const explorer = new Set(["memory_recall", "memory_smart_search", "memory_sessions", "memory_timeline"]);
const asset = new URL(import.meta.url.endsWith(".ts") ? "../../dist/memory-explorer.html" : "./memory-explorer.html", import.meta.url);

export const memoryApp = {
  uri, name: "Memory explorer", mimeType,
  _meta: { ui: { availableDisplayModes: ["inline", "fullscreen"], csp: { connectDomains: [], resourceDomains: [] } } },
};

function appUri(tool: string, workspace: boolean) {
  return `ui://${workspace ? "agentmemory-workspace" : "agentmemory"}/${tool}.html`;
}

export function appTemplate(workspace: boolean) {
  return { name: "Tool result", uriTemplate: appUri("{tool}", workspace), mimeType, _meta: memoryApp._meta };
}

const catalogs = new Map<boolean, Map<string, string>>();
function catalog(workspace: boolean) {
  let names = catalogs.get(workspace);
  if (!names) {
    names = new Map(getAllTools(workspace ? "workspace" : undefined).map(({ name }) =>
      [name, appUri(name, workspace)]));
    catalogs.set(workspace, names);
  }
  return names;
}

let html: string | undefined;
export function readMemoryApp(requested: unknown, workspace: boolean) {
  if (typeof requested !== "string" || !requested.startsWith("ui://")) return;
  // Some hosts send no toolInfo. Bind the renderer to a registry name, never a client path.
  const shared = !workspace && requested === uri;
  const name = shared ? "" : [...catalog(workspace)].find(([, url]) => url === requested)?.[0];
  if (name === undefined) return;
  html ??= readFileSync(asset, "utf8");
  const text = shared || explorer.has(name) ? html : html.replace('data-tool=""', `data-tool="${name}"`);
  return { contents: [{ uri: requested, mimeType, _meta: memoryApp._meta, text }] };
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

export function withMemoryApp(tool: unknown, supportsView: boolean, workspace = false): unknown {
  if (!record(tool) || typeof tool.name !== "string") return tool;
  const url = catalog(workspace).get(tool.name);
  if (!url) return tool;
  const resourceUri = explorer.has(tool.name) ? uri : url;
  const meta = record(tool._meta) ? tool._meta : {};
  const ui = record(meta.ui) ? meta.ui : {};
  const schema = tool.inputSchema;
  const search = tool.name === "memory_recall" || tool.name === "memory_smart_search";
  // Some hosts discover apps from tool metadata without negotiating the extension.
  // Only change the model's argument schema for clients that explicitly opt in.
  return {
    ...tool,
    _meta: { ...meta, ui: { ...ui, resourceUri } },
    ...(supportsView && search && record(schema) && record(schema.properties) && {
      inputSchema: { ...schema, properties: { view, ...schema.properties } },
    }),
  };
}
