import { stripImportData } from "../../functions/privacy.js";
import { entry, fields, page, rows, text, time, type Entry, type Fields, type Page, type Presenter } from "./results.js";

const states = new Set(["scheduled", "due", "leased", "expired", "completed", "cancelled"]);
const reasons = new Set([
  "Unauthorized", "Permission denied", "Record not found", "Record forgotten", "Record superseded",
  "Passage not found", "Job not found", "Job already closed", "No matching lease", "Lease no longer active",
  "Stale checkpoint", "Current checks incomplete", "Conflicting job event", "Invalid execution window",
  "Workspace policy unavailable", "Workspace embedding worker unavailable",
]);
const notices = new Map([
  ["Stale instructions", "Job instructions changed, or the job is no longer open. Check the job status before trying again."],
]);

function present(render: (data: Fields) => Page | undefined): Presenter {
  return data => {
    if ("error" in data || data.isError === true || data.success === false || data.ok === false ||
        (typeof data.status_code === "number" && data.status_code >= 400)) {
      const reason = text(data.error);
      return page("Workspace request failed", [], {
        noun: "result", notice: notices.get(reason) ?? (reasons.has(reason) ? `${reason}.` : "The outcome could not be confirmed."),
      });
    }
    return render(data) ?? page("Workspace result unavailable", [], {
      noun: "result", notice: "The response did not confirm an outcome.",
    });
  };
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function evidenceText(value: unknown) {
  return stripImportData(text(value));
}

function conversation(row: Fields) {
  return [evidenceText(row.author), evidenceText(row.session)].filter(Boolean).join(" · ");
}

function passages(value: unknown, anchor = "") {
  return rows(value).map(hit => {
    const role = evidenceText(hit.role) || "Passage";
    const relation = hit.relation === "neighbor" || hit.relation === "reference" ? hit.relation : "";
    const session = conversation(hit);
    const summary = evidenceText(hit.summary);
    const location = count(hit.message) && count(hit.start) && count(hit.end)
      ? `Message ${hit.message} · offsets ${hit.start}–${hit.end}` : "";
    return entry(evidenceText(hit.content), [role, relation].filter(Boolean).join(" · "), {
      body: [session, location, summary && `Writer’s summary: ${summary}`].filter(Boolean).join("\n"),
      time: time(hit.date), anchor: !!anchor && hit.id === anchor, group: anchor ? role : session,
    });
  });
}

function search(data: Fields) {
  if (!Array.isArray(data.results)) return;
  const metrics = count(data.indexedSessions) ? [{ label: "Indexed sessions", value: data.indexedSessions }] : [];
  return page("Workspace search", passages(data.results), {
    noun: "passage", notice: data.results.length ? "" : "No matching passages.", metrics,
  });
}

function get(data: Fields) {
  const window = fields(data.window);
  if (Array.isArray(window.passages)) {
    const notice = [
      window.hasBefore === true && "Earlier passages are available.",
      window.hasAfter === true && "Later passages are available.",
    ].filter(Boolean).join(" ");
    return page("Conversation window", passages(window.passages, text(window.anchor)), { noun: "passage", notice });
  }
  const record = fields(data.record);
  if (!Array.isArray(record.messages)) return;
  const summary = evidenceText(record.summary);
  const notice = [
    text(data.supersededBy) && "A newer record supersedes this one.",
    text(record.supersedes) && "This record replaces an earlier version.",
    summary && `Writer’s summary: ${summary}`,
  ].filter(Boolean).join(" ");
  const messages = rows(record.messages).map(message => {
    const role = evidenceText(message.role) || "Message";
    return entry(evidenceText(message.content), role, { group: role, time: time(message.timestamp) });
  });
  return page(conversation(record) || "Workspace record", messages, { noun: "message", notice });
}

function inventory(data: Fields) {
  if (!Array.isArray(data.records)) return;
  const records = rows(data.records);
  const current = { title: "Current records", count: 0, messages: 0 };
  const historical = { title: "Superseded records", count: 0, messages: 0 };
  for (const record of records) {
    const group = text(record.supersededBy) ? historical : current;
    group.count++;
    if (Array.isArray(record.messages)) group.messages += record.messages.length;
  }
  const groups = [current, historical].filter(group => group.count).map(group =>
    entry(group.title, `${group.count} record${group.count === 1 ? "" : "s"}`, {
      body: `${group.messages} message${group.messages === 1 ? "" : "s"}`,
      meter: { value: group.count, max: records.length },
    }));
  return page("Workspace export", groups, {
    noun: "group", notice: records.length ? "Only counts are shown." : "No records to export.",
    metrics: [{ label: "Records", value: records.length }, { label: "Messages", value: current.messages + historical.messages }],
  });
}

function recordOutcome(data: Fields, title: string) {
  if (!text(data.id)) return;
  return page("Workspace record", [entry(title, data.replay === true ? "Replay" : "Record")], { noun: "record" });
}

function dateLine(label: string, value: unknown) {
  if (count(value) && time(value) !== undefined) return `${label}: ${new Date(value).toISOString()}`;
}

function jobCard(job: Fields, title: string, label: string, snapshot = false) {
  if (!text(job.id)) return;
  const metrics: Page["metrics"] = [];
  if (count(job.revision)) metrics.push({ label: "Revision", value: job.revision });
  if (count(job.step)) metrics.push({ label: "Step", value: job.step });
  const attempts = snapshot ? job.attempt : job.attempts;
  if (count(attempts)) metrics.push({ label: "Attempts", value: attempts });
  const lines = [
    dateLine("Run at", job.runAt), dateLine("Lease until", job.leaseUntil), dateLine("Deadline", job.expiresAt),
    dateLine("Completed", job.completedAt), dateLine("Cancelled", job.cancelledAt),
  ];
  let meter: Entry["meter"];
  let notice = "";
  if (snapshot && job.checkpoint) {
    const checkpoint = fields(job.checkpoint);
    if (checkpoint.revision !== job.revision) {
      notice = "The last checkpoint belongs to a different revision. Its checks no longer apply.";
    } else {
      const checks = rows(checkpoint.checks);
      if (checks.length) {
        meter = { value: checks.filter(check => check.passed === true).length, max: checks.length };
        lines.push(`Recorded checks passed: ${meter.value} of ${meter.max}`);
      }
    }
  }
  return page("Workspace job", [entry(title, label, { body: lines.filter(Boolean).join("\n"), meter })], {
    noun: "job", metrics, notice,
  });
}

function lease(data: Fields, claim: boolean) {
  if (claim && data.job === null) return page("Workspace queue", [], { noun: "job", notice: "No job is due." });
  const job = fields(data.job);
  if (!count(job.revision) || !count(job.step) || !dateLine("Lease until", job.leaseUntil)) return;
  return jobCard(job, claim ? "Job claimed" : "Lease verified", "Leased", true);
}

function close(data: Fields, state: "completed" | "cancelled") {
  if (data.replay === true) return jobCard(data, `Job already ${state}`, "Replay");
  if (data.state === state) return jobCard(data, `Job ${state}`, "Job status");
}

export const workspace = {
  workspace_search: present(search),
  workspace_get: present(get),
  workspace_export: present(inventory),
  workspace_save: present(data => {
    if (typeof data.replay === "boolean") return recordOutcome(data, data.replay ? "Record already saved" : "Record saved");
  }),
  workspace_forget: present(data => recordOutcome(data, "Record forgotten")),
  workspace_schedule: present(data => {
    const state = text(data.state);
    if (states.has(state) && typeof data.replay === "boolean") {
      return jobCard(data, `Job ${state}`, data.replay ? "Replay" : "New job");
    }
  }),
  workspace_claim: present(data => lease(data, true)),
  workspace_check: present(data => lease(data, false)),
  workspace_renew: present(data => {
    if (dateLine("Lease until", data.leaseUntil)) return jobCard(data, "Lease renewed", "Leased");
  }),
  workspace_checkpoint: present(data => {
    if (count(data.step) && data.step > 0) return jobCard(data, "Checkpoint saved", "Progress");
  }),
  workspace_steer: present(data => {
    if (count(data.revision) && data.revision > 0) return jobCard(data, "Job revised", "Revision");
  }),
  workspace_ack: present(data => close(data, "completed")),
  workspace_cancel: present(data => close(data, "cancelled")),
  workspace_status: present(data => {
    const state = text(data.state);
    if (states.has(state)) return jobCard(data, `Job ${state}`, "Job status");
  }),
} satisfies Record<string, Presenter>;
