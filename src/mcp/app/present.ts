import { connections } from "./connections.js";
import { coordination } from "./coordination.js";
import { history } from "./history.js";
import { knowledge } from "./knowledge.js";
import { maintenance } from "./maintenance.js";
import { page, pageFor, text, unpack, type Fields, type Page, type Presenter, type ToolReply } from "./results.js";
import { workspace } from "./workspace.js";

export const presenters: Record<string, Presenter> = {
  memory_recall: pageFor,
  memory_smart_search: pageFor,
  memory_sessions: pageFor,
  memory_timeline: pageFor,
  ...connections,
  ...coordination,
  ...history,
  ...knowledge,
  ...maintenance,
  ...workspace,
};

export function present(tool: string, reply: ToolReply, input: Fields): Page {
  if (!Object.hasOwn(presenters, tool)) throw new Error("Unknown app");
  const block = Array.isArray(reply.content) && reply.content.find(item => item?.type === "text");
  const raw = text(block?.text);
  if (reply.isError && Object.hasOwn(workspace, tool)) {
    return presenters[tool]({ error: raw }, {});
  }
  const disabled = /^(Claude bridge|Knowledge graph|Consolidation|Team memory|Snapshots) not enabled\./.exec(raw);
  if (disabled) return page(disabled[1], [], { notice: "This feature is disabled. See the tool response for setup." });
  const data = unpack(reply, tool);
  if ((data.error || data.success === false) && (Object.hasOwn(connections, tool) || tool.startsWith("memory_commit"))) {
    return page("Request failed", [], { notice: "See the tool response for details." });
  }
  return presenters[tool](reply.isError ? { ...data, isError: true } : data, input);
}
