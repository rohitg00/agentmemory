import { entry, fields, page, rows, strings, text, time, type Entry, type Fields, type Presenter } from "./results.js";

const label = (...parts: string[]) => parts.filter(Boolean).join(" · ");
const lines = (...parts: string[]) => parts.filter(Boolean).join("\n");
const detail = (name: string, value: unknown) => text(value) && `${name}: ${text(value)}`;

function date(name: string, value: unknown) {
  const ms = time(value);
  return ms === undefined ? "" : `${name}: ${new Date(ms).toUTCString()}`;
}

function counts(values: Fields) {
  return Object.entries(values).flatMap(([label, value]) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? [{ label, value }] : []);
}

function checked(render: Presenter): Presenter {
  return (data, input) => {
    if (data.error || data.success === false) {
      return page("Request failed", [], { notice: "See the tool response for details." });
    }
    if (data.success === true) {
      const result = render(data, input);
      if (result.entries.length || result.notice) return result;
    }
    return page("Result unavailable", [], { notice: "The tool returned an unexpected response." });
  };
}

function feed(heading: string, noun: string, items: unknown, describe: (row: Fields) => Entry) {
  const entries = rows(items).map(describe).filter(item => item.title);
  return page(heading, entries, {
    noun, initial: entries.filter(item => item.time !== undefined).length >= 2 ? "timeline" : "list",
    notice: Array.isArray(items) && !items.length ? `No ${noun}s returned.` : "",
  });
}

function action(row: Fields, context: Fields = {}) {
  const priority = row.priority;
  const meter = typeof priority === "number" && priority >= 1 && priority <= 10 ? { value: priority, max: 10 } : undefined;
  const group = text(row.status);
  const score = context.score ?? row.score;
  const requires = rows(context.edges).filter(edge => edge.type === "requires").map(edge => text(edge.targetActionId));
  return entry(text(row.title), label(
    group, meter ? `Priority ${meter.value}/10` : "", Number.isFinite(score) ? `Score ${score}` : "",
    context.leased === true ? "Leased" : "",
  ) || "Action", {
    group, meter, time: time(row.updatedAt) ?? time(row.createdAt),
    body: lines(
      text(row.description), detail("Result", row.result), detail("Requires", requires.filter(Boolean).join(", ")),
      detail("Blocked by", strings(context.blockers).join(", ")), detail("Assigned to", row.assignedTo),
      detail("Project", row.project), detail("Tags", strings(row.tags).join(", ")),
      detail("Action", text(row.id, row.actionId)), detail("Parent", row.parentId),
    ),
  });
}

const totals = (data: Fields) => counts({ Unblocked: data.totalUnblocked, "Total actions": data.totalActions });

const lease = checked((data, input) => {
  if (data.released === true) {
    return page("Lease released", [entry(text(input.actionId, "Lease"), "Released", {
      body: detail("Agent", input.agentId),
    })], { noun: "lease" });
  }
  const item = fields(data.lease);
  const renewed = time(item.renewedAt);
  const group = text(item.status);
  return page("Action lease", [entry(text(item.actionId), label(group, text(item.agentId)), {
    group, time: renewed ?? time(item.acquiredAt),
    body: lines(date("Expires", item.expiresAt), date("Renewed", item.renewedAt), detail("Lease", item.id)),
  })], { noun: "lease", notice: data.message === "Already holding this lease" && text(item.actionId) ? data.message : "" });
});

function routine(data: Fields) {
  const run = fields(data.run);
  // Step orders can be sparse and need not match the order of actionIds.
  const steps = Object.entries(fields(run.stepStatus)).flatMap(([order, status]) =>
    /^-?\d+$/.test(order) && ["pending", "active", "done", "failed"].includes(text(status))
      ? [`Step ${order}: ${status}`] : []);
  return page("Routine run", [entry(text(run.routineId, run.id), text(run.status, "Run"), {
    group: text(run.status), time: time(run.startedAt),
    body: lines(detail("Run", run.id), detail("Started by", run.initiatedBy), ...steps,
      detail("Actions", strings(run.actionIds).join(", "))),
  })], { noun: "run", metrics: counts({ "Actions created": data.actionsCreated }) });
}

function signal(row: Fields) {
  const group = text(row.type, "Signal");
  return entry(text(row.content), label(group, `${text(row.from, "Unknown")} → ${text(row.to, "Broadcast")}`), {
    group, time: time(row.createdAt),
    body: lines(detail("Signal", row.id), detail("Thread", row.threadId), detail("Reply to", row.replyTo),
      date("Read", row.readAt), date("Expires", row.expiresAt)),
  });
}

function gate(row: Fields) {
  const group = text(row.status);
  return entry(text(row.name, row.id), label(group, text(row.type)), {
    group, time: time(row.resolvedAt) ?? time(row.triggeredAt) ?? time(row.createdAt),
    body: lines(text(row.description), detail("ID", row.id), detail("Resolved by", row.resolvedBy),
      detail("Linked actions", strings(row.linkedActionIds).join(", ")), date("Expires", row.expiresAt)),
  });
}

function gatePage(heading: string, item: unknown, data: Fields) {
  return page(heading, [gate(fields(item))], {
    noun: heading.toLowerCase(), metrics: counts({ "Actions unblocked": data.unblockedCount }),
  });
}

const sentinel = checked(data => gatePage("Sentinel", data.sentinel, data));

export const coordination = {
  memory_action_create: checked(data => page("Action created", [action(fields(data.action), data)], { noun: "action" })),
  memory_action_update: checked(data => page("Action updated", [action(fields(data.action))], { noun: "action" })),
  memory_frontier: checked(data => {
    const entries = rows(data.frontier).map(row => action(fields(row.action), row));
    return page("Ranked actions", entries, {
      noun: "action", metrics: totals(data),
      notice: Array.isArray(data.frontier) && !data.frontier.length ? "No actions returned." : "",
    });
  }),
  memory_next: checked(data => page("Next action", [action(fields(data.suggestion))], {
    noun: "action", metrics: totals(data), notice: data.suggestion === null ? "No actionable work found." : "",
  })),
  memory_lease(data, input) {
    if (data.success === false && data.error === "action already leased") {
      return page("Lease unavailable", [], {
        noun: "lease", notice: label("Action already leased", detail("Held by", data.heldBy), date("Expires", data.expiresAt)),
      });
    }
    return lease(data, input);
  },
  memory_routine_run: checked(routine),
  memory_signal_send: checked(data => page("Signal sent", [signal(fields(data.signal))], { noun: "signal" })),
  memory_signal_read: checked(data => feed("Signals", "signal", data.signals, signal)),
  memory_checkpoint: checked(data => Array.isArray(data.checkpoints)
    ? feed("Checkpoints", "checkpoint", data.checkpoints, gate)
    : gatePage("Checkpoint", data.checkpoint, data)),
  memory_sentinel_create: sentinel,
  memory_sentinel_trigger: sentinel,
  memory_sketch_create: checked(data => {
    const sketch = fields(data.sketch);
    return page("Sketch", [entry(text(sketch.title), text(sketch.status, "Sketch"), {
      group: text(sketch.status), time: time(sketch.createdAt),
      body: lines(text(sketch.description), detail("Sketch", sketch.id), detail("Project", sketch.project),
        date("Expires", sketch.expiresAt), detail("Actions", strings(sketch.actionIds).join(", "))),
    })], { noun: "sketch" });
  }),
  memory_sketch_promote: checked((data, input) => page("Sketch promotion",
    strings(data.promotedIds).map(id => entry(id, "Promoted", { body: detail("Sketch", input.sketchId) })), {
      noun: "action", notice: Array.isArray(data.promotedIds) && !data.promotedIds.length ? "No actions were promoted." : "",
    })),
} satisfies Record<string, Presenter>;
