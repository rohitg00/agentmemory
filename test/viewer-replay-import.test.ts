import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const viewer = readFileSync("src/viewer/index.html", "utf8");

async function importResult(result: Record<string, unknown>) {
  const source = ["esc", "shortId", "fmtNum", "runReplayImport"].map(name => {
    const match = viewer.match(new RegExp(`^    (?:async )?function ${name}\\([\\s\\S]*?^    }`, "m"));
    if (!match) throw new Error(`Viewer function ${name} not found`);
    return match[0];
  }).join("\n");
  const replay = { importStatus: { err: false, html: "" } };
  const run = new Function("state", "api", "document", "renderReplay", source + "\nreturn runReplayImport();");
  await run({ replay }, async () => result, { getElementById: () => null }, () => {});
  return replay.importStatus;
}

it("keeps successful replay counts and links visible alongside skipped conflicts", async () => {
  const status = await importResult({
    success: true, imported: 2, observations: 3, conflicts: 1, sessionIds: ["app/one"], truncated: true, maxFiles: 3,
  });
  expect(status.err).toBe(true);
  expect(status.html).toContain("Imported 2 files with 3 observations");
  expect(status.html).toContain("Skipped 1 file");
  expect(status.html).toContain("different profile, project or agent");
  expect(status.html).toContain('href="#replay/app%2Fone"');
  expect(status.html).toContain("maxFiles");
  expect(status.html).not.toContain("traversal safety cap");
});

it("explains the traversal cap without losing partial results or suggesting a higher file limit", async () => {
  const status = await importResult({
    success: true, imported: 1, observations: 2, conflicts: 1, sessionIds: ["app/one"],
    truncated: true, traversalCapped: true, maxFiles: 200,
  });
  expect(status.err).toBe(true);
  expect(status.html).toContain("Imported 1 file with 2 observations");
  expect(status.html).toContain("Skipped 1 file");
  expect(status.html).toContain('href="#replay/app%2Fone"');
  expect(status.html).toContain("traversal safety cap");
  expect(status.html).toContain("smaller subdirectories");
  expect(status.html).not.toContain("maxFiles");
  expect(status.html).not.toContain("200 files");
});

it("does not call a folder empty when the scan stopped before finding any transcripts", async () => {
  const status = await importResult({
    success: true, imported: 0, observations: 0, truncated: true, traversalCapped: true, maxFiles: 200,
  });
  expect(status.err).toBe(true);
  expect(status.html).toContain("Imported 0 files with 0 observations");
  expect(status.html).toContain("traversal safety cap");
  expect(status.html).not.toContain("No .jsonl transcripts");
  expect(status.html).not.toContain("maxFiles");
});

it("distinguishes a batch of conflicts from an empty folder", async () => {
  const status = await importResult({
    success: false, error: "Session ownership conflict", imported: 0, observations: 0, conflicts: 2,
  });
  expect(status.err).toBe(true);
  expect(status.html).toContain("Imported 0 files with 0 observations");
  expect(status.html).toContain("Skipped 2 files");
  expect(status.html).toContain("Check the source folder");
  expect(status.html).not.toContain("No .jsonl transcripts");
});

it("does not flag a successful import from an older daemon without a conflict count", async () => {
  const status = await importResult({ success: true, imported: 1, observations: 1 });
  expect(status.err).toBe(false);
  expect(status.html).toBe("Imported 1 file with 1 observation.");
});
