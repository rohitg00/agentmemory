import { z } from "zod";
import { input } from "../functions/workspace-schema.js";
import type { McpToolDef } from "./tools-registry.js";

const descriptions = {
  save: "Save attributed messages. Reuse eventId only when retrying the same write. Timestamps are Unix milliseconds. Optionally attach a summary or correct an earlier batch using supersedes.",
  search: "Find source passages and related evidence. Verify the original source before acting. Set ranking to hybrid for a configured local embedding worker. Set groupBy to session to find one passage per conversation. Set expand to false to skip link expansion. Narrow a follow-up by session, from (inclusive ms), until (exclusive ms) or exclude passage IDs.",
  get: "Recover the original batch for a passage. Pass its sourceId as id. For nearby session passages set window with the passage message and start offsets.",
  forget: "Remove a saved batch by id. Only retries by the same principal with the original eventId in the same project and team scope are blocked. Without eventId, another save creates a new record.",
  export: "Export this project's live memory records.",
  schedule: "Queue an instruction within runAt and expiresAt, both Unix milliseconds. requirements lists checks needed to finish.",
  claim: "Lease one due job. A null job means no work. Treat the receipt as private and verify the latest revision before acting.",
  check: "Verify the lease, read the current instructions and recover the last checkpoint before taking action.",
  renew: "Extend the active lease without changing the job deadline.",
  checkpoint: "Save observed progress, the next action and check results for this revision and step. Exclude secrets and private reasoning.",
  steer: "Replace instructions for the current revision. The deadline stays fixed and old checks must be repeated.",
  ack: "Complete the current revision and step after checking the lease and verifying all requirements.",
  cancel: "Stop an unfinished job and invalidate the lease. External effects already sent cannot be rolled back.",
  status: "Read job state and deadlines without retrieving a receipt or instruction.",
} satisfies Record<z.infer<typeof input>["op"], string>;

const readOnly = new Set(["search", "get", "export", "status", "check"]);
const destructive = new Set(["forget", "cancel", "steer", "ack"]);

export function workspaceTools(): McpToolDef[] {
  return input.options.map(schema => {
    const op = schema.shape.op.value;
    const json = z.toJSONSchema(schema, { io: "input" });
    const { op: _operation, ...properties } = json.properties as McpToolDef["inputSchema"]["properties"];
    const required = (json.required ?? []).filter(field => field !== "op");
    return {
      name: "workspace_" + op,
      description: descriptions[op] + " Omit team for private access. Set team only for an authorized shared project.",
      inputSchema: { type: "object", properties, required, additionalProperties: false },
      annotations: { readOnlyHint: readOnly.has(op), destructiveHint: destructive.has(op),
        idempotentHint: readOnly.has(op), openWorldHint: false },
    };
  });
}

export function workspaceArguments(tool: string, args: Record<string, unknown>) {
  const op = tool.startsWith("workspace_") ? tool.slice("workspace_".length) : "";
  if (!Object.hasOwn(descriptions, op) || Object.hasOwn(args, "op")) throw new Error("Invalid workspace tool or arguments");
  return { ...args, op };
}
