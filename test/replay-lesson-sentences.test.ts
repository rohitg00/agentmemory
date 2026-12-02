import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/functions/search.js", () => ({ indexRecords: vi.fn() }));

describe("replay lesson extraction", () => {
  it("keeps the complete sentence instead of slicing at the trigger word", async () => {
    const root = mkdtempSync(join(tmpdir(), "am-replay-lessons-"));
    const previousRoot = process.env.AGENTMEMORY_IMPORT_ROOT;
    process.env.AGENTMEMORY_IMPORT_ROOT = root;
    try {
      const sessionId = "lesson-sentence-session";
      const path = join(root, "session.jsonl");
      const prompt = [
        "The watchdog must never restart on ROUTE_MISSING_404 unless the recovery probe passes.",
        "Use docker compose for local dependencies.",
        "When a migration fails, always restore the backup before retrying.",
        "When the error rate exceeds 0.5%, always roll back the deployment.",
        "Never change the value while editing config.yaml.",
        "If the recovery probe fails,\nnever restart the watchdog.",
        "If the watchdog is disabled (e.g. during maintenance), never restart the worker.",
        "**Should we always skip the backup?!** Never skip the backup when restoring production.",
        "If the worker prints `DISCONNECTED!` never restart the watchdog.",
        "Always validate the certificate against the root CA.",
        "Only in local development:\n- Never restart the watchdog during a migration.",
        "Never increase worker concurrency to\n10.\nKeep the probe enabled.",
        "In Markdown, escape a backtick as \\`. Never restart the watchdog before the probe passes. The escape is written as \\`.",
      ].join(" ");
      const longCodeLine = `const values=[${Array.from({ length: 12_000 }, (_, index) => index / 3).join(",")}]; values.map(String); always validate generated code.`;
      const entries = [
        ["lesson-sentence-entry", prompt],
        ["lesson-question-entry", "Should we always skip the backup? Always verify the backup before retrying"],
        ["lesson-long-line-entry", longCodeLine],
        [
          "lesson-checklist-entry",
          "- Always use the migration path you are instructed to\n- Should we restart the watchdog now?\n- Never restart the watchdog until the probe passes.",
        ],
        [
          "lesson-inline-backslash-entry",
          "Always verify the path `C:\\logs\\` before retrying. Never deploy without a backup. Use `status` to check progress.",
        ],
        [
          "lesson-nested-checklist-entry",
          "- Always verify the backup before restoring:\n  - Does the backup include the latest migration?\n  - Never restart the watchdog until the probe passes.",
        ],
        [
          "lesson-adjacent-backtick-entry",
          "When the log shows " + "\\``FAILED!` never restart the worker.",
        ],
      ].map(([uuid, content]) => JSON.stringify({
        type: "user",
        uuid,
        sessionId,
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user", content },
      }));
      writeFileSync(path, entries.join("\n"));

      const { registerReplayFunctions } = await import("../src/functions/replay.js");
      const sdk = mockSdk({ looseTrigger: true });
      const kv = mockKV();
      registerReplayFunctions(sdk as never, kv as never);
      const result = await sdk.trigger("mem::replay::import-jsonl", { path }) as { success?: boolean };
      expect(result.success).toBe(true);

      const lessons = await kv.list<{ content: string }>(KV.lessons);
      const contents = lessons.map((lesson) => lesson.content);
      expect(contents).toContain(
        "The watchdog must never restart on ROUTE_MISSING_404 unless the recovery probe passes.",
      );
      expect(contents).toContain(
        "When a migration fails, always restore the backup before retrying.",
      );
      expect(contents).toContain(
        "When the error rate exceeds 0.5%, always roll back the deployment.",
      );
      expect(contents).toContain(
        "Never change the value while editing config.yaml.",
      );
      expect(contents).not.toContain(
        "never restart on ROUTE_MISSING_404 unless the recovery probe passes.",
      );
      expect(contents).not.toContain("Should we always skip the backup?");
      expect(contents).not.toContain("Always verify the backup before retrying");
      expect(contents).toContain("If the recovery probe fails, never restart the watchdog.");
      expect(contents).not.toContain("never restart the watchdog.");
      expect(contents).toContain("If the watchdog is disabled (e.g. during maintenance), never restart the worker.");
      expect(contents).not.toContain("during maintenance), never restart the worker.");
      expect(contents).toContain("Never skip the backup when restoring production.");
      expect(contents).toContain("If the worker prints `DISCONNECTED!` never restart the watchdog.");
      expect(contents).not.toContain("never restart the watchdog.");
      expect(contents).toContain("Always validate the certificate against the root CA.");
      expect(contents).toContain("- Always use the migration path you are instructed to");
      expect(contents).toContain("- Never restart the watchdog until the probe passes.");
      expect(contents.some((content) => content.includes("migration path") && content.includes("Never restart"))).toBe(false);
      expect(contents).toContain("Only in local development: - Never restart the watchdog during a migration.");
      expect(contents).toContain("Never increase worker concurrency to 10.");
      expect(contents).not.toContain("Never increase worker concurrency to");
      expect(contents).toContain("Never restart the watchdog before the probe passes.");
      expect(contents).toContain("Always verify the path `C:\\logs\\` before retrying.");
      expect(contents).toContain("Never deploy without a backup.");
      expect(contents.some((content) => content.includes("C:\\logs\\") && content.includes("Never deploy"))).toBe(false);
      expect(contents).toContain("- Always verify the backup before restoring:");
      expect(contents).not.toContain("Does the backup include the latest migration?");
      expect(contents).toContain("When the log shows " + "\\``FAILED!` never restart the worker.");
      expect(contents).not.toContain("never restart the worker.");
      expect(contents.some((content) => content.includes("escape a backtick") && content.includes("Never restart"))).toBe(false);
      expect(contents).not.toContain("**Should we always skip the backup?!**");
      expect(contents).not.toContain("Should we always skip the backup?!");
      expect(contents.some((content) => content.length > 220)).toBe(false);
    } finally {
      if (previousRoot === undefined) delete process.env.AGENTMEMORY_IMPORT_ROOT;
      else process.env.AGENTMEMORY_IMPORT_ROOT = previousRoot;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
