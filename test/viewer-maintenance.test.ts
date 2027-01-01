import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const viewer = readFileSync("src/viewer/index.html", "utf8");

function panel() {
  const names = ["esc", "formatTime", "fmtNum", "maintenanceTokens", "maintenancePanelHtml", "loadMaintenance", "handleMaintenanceAction"];
  const source = names.map(name => {
    const match = viewer.match(new RegExp(`^    (?:async )?function ${name}\\([\\s\\S]*?^    }`, "m"));
    if (!match) throw new Error(`Missing viewer function ${name}`);
    return match[0];
  }).join("\n");
  const data = {
    enabled: true, windows: ["01:00-07:00"], timezone: "Europe/Moscow", open: false,
    offset: 0, pageSize: 25, total: 27, failed: 1,
    usage: { daily: 32, dailyLimit: 100, monthly: 400, estimatedDaily: 4, estimatedMonthly: 16 },
    jobs: [
      { id: "a", operation: "compress", state: "failed", retries: 3, failedAt: 50000, lastError: "<private>" },
      { id: "b", operation: "summarize", state: "scheduled", retries: 0 },
      { id: "c", operation: "graph", state: "running", retries: 0 },
      { id: "d", operation: "skill", state: "completed", retries: 0 },
    ],
  };
  const maintenance = { data, offset: 0, request: 0, busy: false, notice: "", failed: false };
  const confirm = vi.fn(() => true);
  const apiGet = vi.fn(async () => data);
  const apiPost = vi.fn(async () => ({ accepted: 1 }));
  const globals = {
    window: { confirm }, apiGet, apiPost, maintenance, paintMaintenance: vi.fn(),
    state: { activeTab: "health" }, conn: { state: "live" }, store: { lastHealthAt: 1 },
  };
  const ui = new Function(...Object.keys(globals), `${source}\nreturn { maintenancePanelHtml, handleMaintenanceAction };`)(...Object.values(globals));
  const render = () => ui.maintenancePanelHtml(maintenance) as string;
  const act = (command: string, id?: string) => ui.handleMaintenanceAction(command, id) as Promise<void>;
  return { render, act, maintenance, confirm, apiPost, apiGet };
}

it("shows the schedule, usage, safe failure details and only eligible actions", () => {
  const { render, maintenance } = panel();
  const html = render();
  expect(html).toContain("01:00-07:00");
  expect(html).toContain("Europe/Moscow");
  expect(html).toContain("32 / 100 tokens");
  expect(html).toContain("16 estimated tokens");
  expect(html).toContain("3 retries");
  expect(html).toContain("&lt;private&gt;");
  expect(html).not.toContain("<private>");
  expect(html).toContain('data-action="maintenance-retry" data-job="a"');
  expect(html).toContain('data-action="maintenance-run" data-job="b"');
  expect(html).not.toMatch(/data-job="[cd]"/);
  expect(html).toContain("Retry all failed (1)");
  maintenance.data.enabled = false;
  expect(render()).toContain("Queue controls are off");
  expect(render()).not.toContain("Retry all failed");
});

it("requires confirmation, blocks double clicks and sends only the selected action and job", async () => {
  const { act, confirm, apiPost, apiGet } = panel();
  confirm.mockReturnValueOnce(false);
  await act("retry", "a");
  expect(apiPost).not.toHaveBeenCalled();
  await Promise.all([act("retry", "a"), act("retry", "a")]);
  await act("run", "b");
  await act("retry_failed");
  expect(apiPost.mock.calls).toEqual([
    ["maintenance", { action: "retry", id: "a" }],
    ["maintenance", { action: "run", id: "b" }],
    ["maintenance", { action: "retry_failed" }],
  ]);
  await act("next");
  expect(apiGet).toHaveBeenLastCalledWith("maintenance?offset=25");
});
