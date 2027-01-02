import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("iii-sdk", () => ({}));
vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/functions/search.js", () => ({
  indexRecords: vi.fn(),
  getSearchIndex: vi.fn(),
  vectorIndexRemove: vi.fn(),
  flushIndexSave: vi.fn(),
}));

import { registerReplayFunctions } from "../src/functions/replay.js";
import { registerLessonsFunctions } from "../src/functions/lessons.js";
import { registerDiagnosticsFunction } from "../src/functions/diagnostics.js";
import { extractLessonSentences, isUsableLesson } from "../src/replay/lesson-extract.js";
import { fingerprintId, KV } from "../src/state/schema.js";
import { currentAuditScope, mockKV, mockSdk } from "./helpers/mocks.js";
import type { Crystal, DiagnosticCheck, Lesson } from "../src/types.js";

describe("extractLessonSentences", () => {
  it("keeps the subject of a sentence whose trigger is mid-sentence", () => {
    expect(extractLessonSentences("The watchdog must never restart on `ROUTE_MISSING_404`. Then it pages.")).toEqual([
      "The watchdog must never restart on `ROUTE_MISSING_404`.",
    ]);
  });

  it("does not cut a sentence at an abbreviation or initialism", () => {
    expect(extractLessonSentences("Never ship to the U.S. without a compliance review.")).toEqual([
      "Never ship to the U.S. without a compliance review.",
    ]);
    expect(extractLessonSentences("Use a sandbox, e.g. staging, and always run the smoke test first.")).toEqual([
      "Use a sandbox, e.g. staging, and always run the smoke test first.",
    ]);
  });

  it("joins soft-wrapped lines and keeps list items as their own sentences", () => {
    expect(extractLessonSentences("Make sure the\nmigration runs before the deploy starts.")).toEqual([
      "Make sure the migration runs before the deploy starts.",
    ]);
    expect(extractLessonSentences("Rules:\n- Never commit secrets to the repo\n- Always run the linter before pushing")).toEqual([
      "Never commit secrets to the repo",
      "Always run the linter before pushing",
    ]);
  });

  it("ignores triggers inside identifiers, wiki links and code", () => {
    expect(extractLessonSentences("See [[dont-repeat-yourself]] for the slug used by the page.")).toEqual([]);
    expect(extractLessonSentences("Link it as dont-repeat-yourself]]/some-page in the index.")).toEqual([]);
    expect(extractLessonSentences("The alias is [[dont-repeat-yourself|don't]] in the wiki.")).toEqual([]);
    expect(extractLessonSentences("Pass the never_retry flag and the always-on option here.")).toEqual([]);
    expect(extractLessonSentences("Run the script with the `--never-ask` flag in CI.")).toEqual([]);
    expect(extractLessonSentences("```\nalways = true; // never mind the details here.\n```")).toEqual([]);
    expect(extractLessonSentences("We **never** push straight to the main branch.")).toEqual([
      "We **never** push straight to the main branch.",
    ]);
  });

  it("splits after an abbreviation that ends a sentence before a lesson", () => {
    expect(extractLessonSentences("We ship builds, docs, etc. Always tag the release before publishing.")).toEqual([
      "Always tag the release before publishing.",
    ]);
    expect(extractLessonSentences("The servers sit in the U.S. Never copy customer data out of that region.")).toEqual([
      "Never copy customer data out of that region.",
    ]);
  });

  it("keeps an example introduced by e.g. inside its sentence", () => {
    expect(extractLessonSentences("The alert can be any phrase, e.g. Never push directly to the main branch.")).toEqual([
      "The alert can be any phrase, e.g. Never push directly to the main branch.",
    ]);
  });

  it("after an uncertain abbreviation boundary keeps only a sentence that opens with a trigger", () => {
    expect(extractLessonSentences("We picked deployment plan B. Always run the smoke test before deploying.")).toEqual([
      "Always run the smoke test before deploying.",
    ]);
    expect(extractLessonSentences("The vendor is Acme Inc. Always require a review before release.")).toEqual([
      "Always require a review before release.",
    ]);
    expect(extractLessonSentences("The servers sit in the U.S. Never copy customer data out of that region.")).toEqual([
      "Never copy customer data out of that region.",
    ]);
    expect(extractLessonSentences("The servers sit in the U.S. The watchdog must never restart on failure.")).toEqual([]);
  });

  it("never stores a rule cut short at an abbreviation", () => {
    expect(extractLessonSentences("Never ship to the U.S. Army base without a compliance review.")).toEqual([]);
    expect(extractLessonSentences("Never use production Acme Inc. API keys in test environments.")).toEqual([]);
    expect(extractLessonSentences("Never trust Acme Co. Ltd. certificates without checking their issuer.")).toEqual([]);
    expect(extractLessonSentences("Never deploy the Acme Inc. SDK unless you always verify the signature.")).toEqual([]);
    expect(extractLessonSentences("Never ship to the U.S. Army base unless you always get a compliance review.")).toEqual([]);
  });

  it("treats no as a word unless a number follows", () => {
    expect(extractLessonSentences("The answer is no. Never disable authentication for tests.")).toEqual([
      "Never disable authentication for tests.",
    ]);
    expect(extractLessonSentences("See item No. 5 and never skip the review step.")).toEqual([
      "See item No. 5 and never skip the review step.",
    ]);
    expect(extractLessonSentences("Never deploy firmware for device no. #42 without approval.")).toEqual([
      "Never deploy firmware for device no. #42 without approval.",
    ]);
    expect(extractLessonSentences("Never deploy firmware for device no. A-42 without approval.")).toEqual([]);
  });

  it("looks for triggers and sentence ends outside inline code", () => {
    expect(extractLessonSentences("```git -c color.ui=never status``` prints the status without color.")).toEqual([]);
    expect(extractLessonSentences("Never run `git push --force` on the main branch.")).toEqual([
      "Never run `git push --force` on the main branch.",
    ]);
    expect(extractLessonSentences("Run ``the `example` and never enable unsafe mode`` before deployment.")).toEqual([]);
    expect(extractLessonSentences("Never wrap ``a `tick` inside`` without escaping it first.")).toEqual([
      "Never wrap ``a `tick` inside`` without escaping it first.",
    ]);
    const escaped = "Always show the escaped backtick \\` before the ``literal ` tick`` example.";
    expect(extractLessonSentences(escaped)).toEqual([escaped]);
    expect(isUsableLesson(escaped)).toBe(true);
    expect(extractLessonSentences("- Always check the queue with `empty?` before polling")).toEqual([
      "Always check the queue with `empty?` before polling",
    ]);
  });

  it("treats unicode spaces as sentence gaps", () => {
    expect(extractLessonSentences("Deployment is ready.\u2003Always run the smoke test before deploying.")).toEqual([
      "Always run the smoke test before deploying.",
    ]);
  });

  it("does not open a fence on a line that starts with inline triple-backtick code", () => {
    const text = "```npm run build``` compiles the project.\n```npm test``` checks it.\nAlways run the smoke test before deployment.";
    expect(extractLessonSentences(text)).toEqual(["Always run the smoke test before deployment."]);
  });

  it("keeps single-quoted rules and rejects $-prefixed identifiers", () => {
    expect(extractLessonSentences("'Never commit secrets to the repository.'")).toEqual([
      "'Never commit secrets to the repository.'",
    ]);
    expect(extractLessonSentences("Read the $never variable before updating configuration.")).toEqual([]);
    expect(extractLessonSentences("Read the never$value field before updating configuration.")).toEqual([]);
  });

  it("closes a fence that was opened inside a list item", () => {
    const text = "- ```text\n  example output\n  ```\nAlways validate input before saving it.";
    expect(extractLessonSentences(text)).toEqual(["Always validate input before saving it."]);
  });

  it("treats a list-prefixed fence inside a fenced example as literal", () => {
    const text = "```markdown\n- ```\nAlways use the example configuration for test runs.\n```\nAlways validate input before saving it.";
    expect(extractLessonSentences(text)).toEqual(["Always validate input before saving it."]);
  });

  it("ends an unclosed list-item fence at the first dedented line", () => {
    const text = "- ```text\n  example output\nAlways validate input before saving it.";
    expect(extractLessonSentences(text)).toEqual(["Always validate input before saving it."]);
  });

  it("ends a list-item fence at a sibling item even when the list is nested", () => {
    expect(extractLessonSentences("  - ```text\n    example output\n  - Always validate input before saving it.")).toEqual([
      "Always validate input before saving it.",
    ]);
    const nested = "- Examples and verification\n  - ~~~text\n    sample one\n  - ~~~\n    sample two\n  - Always validate user input before saving it.";
    expect(extractLessonSentences(nested)).toEqual(["Always validate user input before saving it."]);
  });

  it("measures list-item fence indentation in tab-stop columns", () => {
    const spacesCloser = "- ```text\n\tAlways use the example configuration for test runs.\n  ```\nAlways validate input before saving it.";
    expect(extractLessonSentences(spacesCloser)).toEqual(["Always validate input before saving it."]);
    const tabCloser = "- ```text\n\tAlways use the sample configuration.\n\t```\n\nAlways validate input before saving it.";
    expect(extractLessonSentences(tabCloser)).toEqual(["Always validate input before saving it."]);
  });

  it("does not close a list-item fence on a closer indented four or more columns into the item", () => {
    const text = "1.  ```text\n\t\t```\n    Always use the sample configuration.\n    ```\n\nAlways validate input before saving it.";
    expect(extractLessonSentences(text)).toEqual(["Always validate input before saving it."]);
  });

  it("treats a list item with more than four columns of marker padding as indented code", () => {
    const text = "-\t\t```text\n      Always use the sample configuration.\n      ```\nAlways validate input before saving it.";
    expect(extractLessonSentences(text)).toEqual(["Always validate input before saving it."]);
  });

  it("measures a fence opened on a list continuation line from the item's content column", () => {
    const bullet = "- Example\n    ```text\n    sample output\n    ```\nAlways validate input before saving it.";
    expect(extractLessonSentences(bullet)).toEqual(["Always validate input before saving it."]);
    const ordered = "1.  Sample configuration:\n\n    ```text\n    always inside the example.\n    ```\nAlways validate input before saving it.";
    expect(extractLessonSentences(ordered)).toEqual(["Always validate input before saving it."]);
  });

  it("keeps prose bullets aligned with tabs or Unicode spaces", () => {
    expect(extractLessonSentences("•\t\tAlways validate input before saving it.")).toEqual(["Always validate input before saving it."]);
    expect(extractLessonSentences("- \u2003\u2003\u2003\u2003Always validate input before saving it.")).toEqual([
      "Always validate input before saving it.",
    ]);
  });

  it("recognizes fences opened on prose bullets and Unicode-spaced markers", () => {
    const dot = "• ~~~text\n  Always use the sample configuration.\n  ~~~\n\nAlways validate input before saving it.";
    expect(extractLessonSentences(dot)).toEqual(["Always validate input before saving it."]);
    const emSpace = "- \u2003~~~text\n    Always use the sample configuration.\n    ~~~\n\nAlways validate input before saving it.";
    expect(extractLessonSentences(emSpace)).toEqual(["Always validate input before saving it."]);
  });

  it("skips indented code that starts a fresh block inside a list item", () => {
    const text = "- Sample output:\n\n      Always use the example configuration\n\n  Always validate input before saving it";
    expect(extractLessonSentences(text)).toEqual(["Always validate input before saving it"]);
  });

  it("returns to the parent item's content column after a nested list", () => {
    expect(extractLessonSentences("10. Setup:\n    - Check prerequisites.\n\n    Always validate input before saving it.")).toEqual([
      "Always validate input before saving it.",
    ]);
    expect(extractLessonSentences("- Outer\n    - Inner\n\n    Always validate input before saving it.")).toEqual([
      "Always validate input before saving it.",
    ]);
    expect(extractLessonSentences("1. Setup:\n   - Check prerequisites.\n\n         Always use the sample configuration.\n\nDone.")).toEqual([]);
  });

  it("measures an item's content column from ASCII padding, not Unicode text spacing", () => {
    expect(extractLessonSentences("1.  \u2003Sample configuration:\n\n    Always validate input before saving it.")).toEqual([
      "Always validate input before saving it.",
    ]);
  });

  it("keeps a list item's paragraph that follows its indented code", () => {
    expect(extractLessonSentences("-     example.\n  Always validate input before saving it")).toEqual([
      "Always validate input before saving it",
    ]);
  });

  it.each([
    ["a blockquote", "> ```text\n> Never use the primary cluster for this sample run.\n> ```"],
    ["spaced nested blockquotes", "> > ~~~text\n> > Never use the primary cluster for this sample run.\n> > ~~~"],
    ["compact nested blockquotes", ">>```text\n>>Never use the primary cluster for this sample run.\n>>```"],
    ["a list item in a blockquote", "> - ```text\n>   Never use the primary cluster for this sample run.\n>   ```"],
    ["a blockquote in a list item", "- > ~~~\n  > Never use the primary cluster for this sample run.\n  > ~~~"],
    ["a blockquote after consecutive list markers", "- - > ```\n    > Never use the primary cluster for this sample run.\n    > ```"],
  ])("ignores fenced examples in %s", (_label, example) => {
    const lesson = "Always verify the selected cluster before deploying.";
    expect(extractLessonSentences(example)).toEqual([]);
    expect(extractLessonSentences(`${example}\n${lesson}`)).toEqual([lesson]);
  });

  it("ends unclosed fences when the quote depth drops", () => {
    const quotedLesson = "Always check the approved deployment plan";
    const lesson = "Always verify the selected cluster before deploying.";
    const example = "> ```text\n> Never use the primary cluster for this sample run.";
    expect(extractLessonSentences(`${example}\n${lesson}`)).toEqual([lesson]);
    expect(extractLessonSentences(`${example.replace(/^>/gm, "> >")}\n> ${quotedLesson}\n\n${lesson}`)).toEqual([
      quotedLesson,
      lesson,
    ]);
  });

  it("treats extra quote markers inside a fence as literal code", () => {
    const text = "> ```markdown\n>>```\n> Never use the primary cluster for this sample run.\n> ```\n> Always check the approved deployment plan";
    expect(extractLessonSentences(text)).toEqual(["Always check the approved deployment plan"]);
  });

  it.each([">", "- >"])("ends an unclosed quote fence when the list item ends at %s", (prefix) => {
    const text = `- > ~~~\n  > Never use the primary cluster for this sample run.\n${prefix} Always check the approved deployment plan`;
    expect(extractLessonSentences(text)).toEqual(["Always check the approved deployment plan"]);
  });

  it.each([
    ["indented", "    Never use the primary cluster for this sample run.\n"],
    ["fenced", "  ```text\nNever use the primary cluster for this sample run.\n  ```"],
  ])("ignores top-level %s code after a blockquote ends a list", (_label, example) => {
    const lesson = "Always verify the selected cluster before deploying.";
    expect(extractLessonSentences(`- Setup\n> Example\n\n${example}\n${lesson}`)).toEqual([lesson]);
  });

  it("does not open a fence on indented code in a new list item's blockquote", () => {
    const text = "- Setup\n- >     ~~~\n  > Always check the approved deployment plan.";
    expect(extractLessonSentences(text)).toEqual(["Always check the approved deployment plan."]);
  });

  it("starts a new block before indented code in a quote after a paragraph", () => {
    const text = "Setup notes\n>     ~~~\n> Always check the approved deployment plan.";
    expect(extractLessonSentences(text)).toEqual(["Always check the approved deployment plan."]);
  });

  it("requires an ordered list starting at one to interrupt a paragraph with a quoted fence", () => {
    const lesson = "Always check the approved deployment plan.";
    const quote = (marker: string) => `${marker}. > ~~~\n   > ${lesson}`;
    expect(extractLessonSentences(`Setup notes\n${quote("2")}`)).toEqual([lesson]);
    expect(extractLessonSentences(`Setup notes\n${quote("1")}`)).toEqual([]);
    expect(extractLessonSentences(`Setup notes\n\n${quote("2")}`)).toEqual([]);
    expect(extractLessonSentences(`# Setup notes\n${quote("2")}`)).toEqual([]);
  });

  it.each(["Setup notes\n===", "Setup notes\n--", "Setup notes\n ---", "---", "Setup notes\n* * *", "_\t__", "###", "Setup notes\n ### "])(
    "skips a quoted list fence after a heading or divider: %j",
    (prefix) => {
      const lesson = "Always verify the selected cluster before deploying.";
      const text = `${prefix}\n2. > ~~~\n   > Never use the primary cluster for this sample run.\n   > ~~~\n${lesson}`;
      expect(extractLessonSentences(text)).toEqual([lesson]);
    },
  );

  it.each(["===", "Setup notes\n    ===", "Setup notes\n--*", "Setup notes\n= =", "#######", "Setup notes\n    ###"])(
    "does not end a paragraph for non-heading or non-divider text: %j",
    (prefix) => {
      const lesson = "Always verify the selected cluster before deploying.";
      expect(extractLessonSentences(`${prefix}\n2. > ~~~\n   > ${lesson}`)).toEqual([lesson]);
    },
  );

  it.each(["~~~", "```", "- ~~~"])("keeps quoted prose after an over-indented %j fence marker", (marker) => {
    const lesson = "Always verify the selected cluster before deploying.";
    expect(extractLessonSentences(`> Setup notes\n>     ${marker}\n> ${lesson}`)).toEqual([lesson]);
  });

  it.each([
    ["- # Setup", "  "],
    ["- ###", "  "],
    ["<!-- setup -->", ""],
    ["<!--\nNever deploy the sample configuration to production.\n-->", ""],
    ["> <!-- setup -->", "> "],
  ])("skips a quoted list fence following a heading or comment block: %j", (prefix, indent) => {
    const lesson = "Always verify the selected cluster before deploying.";
    const lines = ["2. > ~~~", "   > Never use the primary cluster for this sample run.", "   > ~~~"];
    expect(extractLessonSentences([prefix, ...lines.map((line) => indent + line), lesson].join("\n"))).toEqual([lesson]);
  });

  it("does not end a paragraph at an inline comment", () => {
    const lesson = "Always verify the selected cluster before deploying.";
    expect(extractLessonSentences(`Setup notes <!-- reminder -->\n2. > ~~~\n   > ${lesson}`)).toEqual([lesson]);
  });

  it.each(["<!-- setup -->", "<!--\nsetup\n-->"])("keeps visible text after a comment closer: %j", (comment) => {
    const lesson = "Always verify the selected cluster before deploying.";
    expect(extractLessonSentences(`${comment} ${lesson}`)).toEqual([lesson]);
    expect(extractLessonSentences(`${comment} ~~~\n${lesson}`)).toEqual([lesson]);
  });

  it("keeps indented quoted prose after a lazy continuation but not a blank line", () => {
    const lesson = "Always verify the selected cluster before deploying.";
    const quote = (between: string) => `> Setup notes.\n${between}\n>     ${lesson}`;
    expect(extractLessonSentences(quote("More context."))).toEqual([lesson]);
    expect(extractLessonSentences(quote("More context.\n"))).toEqual([]);
    expect(extractLessonSentences(quote("# New heading"))).toEqual([]);
  });

  it("starts a fresh quoted block when dedenting out of a list item", () => {
    const lesson = "Always verify the selected cluster before deploying.";
    const line = "    Never use the primary cluster for this sample run.";
    expect(extractLessonSentences(`- > Setup notes.\n> ${line}\n> ${lesson}`)).toEqual([lesson]);
    expect(extractLessonSentences(`- > Setup notes.\n  > ${line}\n  > ${lesson}`)).toEqual([line.trim(), lesson]);
  });

  it.each(["<!-- setup -->", "<!--\nsetup\n-->"])("skips adjacent comments after %j", (first) => {
    const lesson = "Always verify the selected cluster before deploying.";
    const hidden = "Never use the primary cluster for this sample run.";
    expect(extractLessonSentences(`${first} <!-- ${hidden} --> ${lesson}`)).toEqual([lesson]);
    expect(extractLessonSentences(`${first} <!--\n${hidden}\n--> ${lesson}`)).toEqual([lesson]);
    expect(extractLessonSentences(`${first} <!-- ${hidden} -->`)).toEqual([]);
  });

  it("ends an unclosed comment when its blockquote ends", () => {
    const lesson = "Always verify the selected cluster before deploying.";
    expect(extractLessonSentences(`> <!-- setup\n> Never use the primary cluster for this sample run.\n${lesson}`)).toEqual([lesson]);
  });

  it("closes quoted fences using tab stops from the start of the line", () => {
    const text = "> ~~~text\n> Never use the primary cluster for this sample run.\n> \t~~~\n> Always check the approved deployment plan.";
    expect(extractLessonSentences(text)).toEqual(["Always check the approved deployment plan."]);
  });

  it("classifies tab-indented quoted prose like its space-expanded equivalent", () => {
    const lesson = "Always check the approved deployment plan.";
    expect(extractLessonSentences(`> \t${lesson}`)).toEqual([lesson]);
    expect(extractLessonSentences(`>   ${lesson}`)).toEqual([lesson]);
  });

  it("closes a list-item fence on its own indented closer", () => {
    const text = "- ```text\n  always inside the example.\n  ```\n- Always validate input before saving it.";
    expect(extractLessonSentences(text)).toEqual(["Always validate input before saving it."]);
  });

  it("keeps lessons after a longer fence that shows a shorter fence", () => {
    const text = "````md\n```\nalways inside the example.\n````\nAlways close the outer fence first.";
    expect(extractLessonSentences(text)).toEqual(["Always close the outer fence first."]);
  });

  it("skips questions and unfinished prose", () => {
    expect(extractLessonSentences("Should we always rebase before merging the branch?")).toEqual([]);
    expect(extractLessonSentences("We should always rebase before merging the branch and")).toEqual([]);
  });

  it("stays linear on long newline runs before a lesson", () => {
    const lesson = "Always validate input before saving it.";
    const newlines = `a,\n${"\n".repeat(200_000)}${lesson}`;
    const mixed = `a,\n${" \t\r\n\u00a0\r\n\n".repeat(200_000)}${lesson}`;
    const dots = `x${".".repeat(200_000)}${" ".repeat(200_000)}${lesson}`;
    const started = performance.now();
    expect(extractLessonSentences(newlines)).toEqual([lesson]);
    expect(extractLessonSentences(mixed)).toEqual([lesson]);
    expect(extractLessonSentences(dots)).toEqual([lesson]);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("isUsableLesson", () => {
  it.each([
    "never pushed**); fair-use",
    "We use **never pushed**); fair-use clauses…",
    "never rounded, never paraphrased into vagueness, never",
    "never weave into the committed graph, never quote sensitive values in summaries —",
    "never mix** (the statistical constraint, from",
    "never delegate critical thinking to",
    "dont-repeat-yourself|don't [[",
    "Never use `rm -rf on the host.",
    "Always do it.",
    "Note: always check the following:",
    "Never call the hook )before( the setup step runs.",
    "Never link [[foo] and bar] in the wiki index.",
    "\"Should we always rebase before merging the branch?\"",
  ])("rejects %j", (content) => {
    expect(isUsableLesson(content)).toBe(false);
  });

  it.each([
    "Always check the queue with `empty?`",
    "Always exclude `node_modules/**` from source archives.",
    "Always escape \\] before escaping \\[ in the pattern.",
    "Always follow the [[team rules] checklist](checklist.md) before publishing.",
    "Don't link out to Spotify, and don't host music either.",
    "The watchdog must never restart on `ROUTE_MISSING_404`.",
    "We **never** push straight to the main branch.",
    "Never commit secrets to the repo",
  ])("accepts %j", (content) => {
    expect(isUsableLesson(content)).toBe(true);
  });
});

type Handler = (data: unknown) => Promise<unknown>;

function line(sessionId: string, uuid: string, text: string, role: "user" | "assistant" = "user", cwd?: string) {
  return JSON.stringify({
    type: role,
    cwd,
    uuid,
    sessionId,
    timestamp: "2026-11-01T00:00:00Z",
    message: { role, content: role === "user" ? text : [{ type: "text", text }] },
  });
}

describe("replay import lessons", () => {
  let folder: string;
  let kv: ReturnType<typeof mockKV>;
  let importJsonl: Handler;

  beforeEach(() => {
    folder = mkdtempSync(join(__dirname, "replay-lessons-"));
    process.env.AGENTMEMORY_IMPORT_ROOT = folder;
    kv = mockKV();
    const handlers = new Map<string, Handler>();
    registerReplayFunctions(
      { registerFunction: (id: string, fn: Handler) => handlers.set(id, fn) } as never,
      kv as never,
    );
    importJsonl = handlers.get("mem::replay::import-jsonl")!;
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    delete process.env.AGENTMEMORY_IMPORT_ROOT;
  });

  function writeSession(name: string, sessionId: string, text: string, project?: string) {
    const path = join(folder, name);
    const cwd = project ? join(folder, project) : undefined;
    writeFileSync(path, [
      line(sessionId, `${sessionId}-u`, "Please help with the deploy.", "user", cwd),
      line(sessionId, `${sessionId}-a`, text, "assistant"),
    ].join("\n"));
    return path;
  }

  async function lessons(): Promise<Lesson[]> {
    return kv.list<Lesson>(KV.lessons);
  }

  it("imports a message with 200k newlines before a lesson in well under a second", async () => {
    const path = writeSession("big.jsonl", "sess-big", `a,\n${"\n".repeat(200_000)}Always validate input before saving it.`);
    const started = performance.now();
    expect(await importJsonl({ path })).toMatchObject({ success: true });
    expect(performance.now() - started).toBeLessThan(1000);
    expect((await lessons()).map((l) => l.content)).toEqual(["Always validate input before saving it."]);
  });

  it("stores whole sentences instead of mid-sentence clauses", async () => {
    const path = writeSession(
      "watchdog.jsonl",
      "sess-watchdog",
      "The watchdog must never restart on ROUTE_MISSING_404. See [[dont-repeat-yourself]] for the slug used by the page.",
    );
    await importJsonl({ path });
    expect((await lessons()).map((l) => l.content)).toEqual([
      "The watchdog must never restart on ROUTE_MISSING_404.",
    ]);
  });

  it("does not reinforce or reset decay when the same session is re-imported", async () => {
    const path = writeSession("same.jsonl", "sess-same", "Always run the smoke test before deploying.");
    await importJsonl({ path });
    const [first] = await lessons();
    await importJsonl({ path });
    await importJsonl({ path });
    const [after] = await lessons();
    expect(after.reinforcements).toBe(0);
    expect(after.lastReinforcedAt).toBeUndefined();
    expect(after.updatedAt).toBe(first.updatedAt);
    expect(after.confidence).toBe(0.4);
    expect(after.sourceIds).toEqual(["sess-same"]);
  });

  it("reinforces once per new session that repeats the lesson", async () => {
    await importJsonl({ path: writeSession("one.jsonl", "sess-one", "Always run the smoke test before deploying.") });
    await importJsonl({ path: writeSession("two.jsonl", "sess-two", "Always run the smoke test before deploying.") });
    await importJsonl({ path: join(folder, "two.jsonl") });
    const [lesson] = await lessons();
    expect(lesson.sourceIds).toEqual(["sess-one", "sess-two"]);
    expect(lesson.reinforcements).toBe(1);
    expect(lesson.confidence).toBeCloseTo(0.46);
    expect(lesson.lastReinforcedAt).toBeDefined();
  });

  it("keeps replay evidence and crystal references in the originating project", async () => {
    const content = "Always run the smoke test before deploying.";
    const one = writeSession("one.jsonl", "sess-one", content, "alpha");
    const two = writeSession("two.jsonl", "sess-two", content, "beta");
    await Promise.all([importJsonl({ path: one }), importJsonl({ path: two })]);
    await importJsonl({ path: writeSession("three.jsonl", "sess-three", content, "beta") });
    await importJsonl({ path: two });

    const rows = await lessons();
    expect(rows).toHaveLength(2);
    expect(rows.find(l => l.project === "alpha")).toMatchObject({
      sourceIds: ["sess-one"], confidence: 0.4, reinforcements: 0,
    });
    expect(rows.find(l => l.project === "beta")).toMatchObject({
      sourceIds: ["sess-two", "sess-three"], reinforcements: 1,
    });
    const crystals = await kv.list<Crystal>(KV.crystals);
    expect(crystals).toHaveLength(3);
    for (const crystal of crystals) {
      const lesson = rows.find(l => l.project === crystal.project);
      expect(crystal.lessons).toEqual([lesson?.id]);
      expect(lesson?.sourceIds).toContain(crystal.sessionId);
    }
  });

  it.each([false, true])("honors a legacy replay ID only in its own project (deleted=%s)", async (deleted) => {
    const content = "Always run the smoke test before deploying.";
    const id = fingerprintId("lesson", content.toLowerCase());
    const original = legacyLesson({ id, content, project: "alpha", deleted, reinforcements: 0 });
    await kv.set(KV.lessons, id, original);
    await importJsonl({ path: writeSession("one.jsonl", "sess-one", content, "alpha") });
    await importJsonl({ path: writeSession("two.jsonl", "sess-two", content, "beta") });
    const rows = await lessons();
    expect(rows).toHaveLength(2);
    const alpha = rows.find(l => l.project === "alpha");
    const beta = rows.find(l => l.project === "beta");
    if (deleted) expect(alpha).toEqual(original);
    else expect(alpha).toMatchObject({ id, sourceIds: ["sess-a", "sess-one"], reinforcements: 1 });
    expect(beta).toMatchObject({ sourceIds: ["sess-two"], reinforcements: 0 });
    const crystals = await kv.list<Crystal>(KV.crystals);
    expect(crystals.find(c => c.project === "alpha")?.lessons).toEqual(deleted ? [] : [id]);
    expect(crystals.find(c => c.project === "beta")?.lessons).toEqual([beta?.id]);
  });

  it.each([false, true])("respects a deleted replay source after a project override (has live rule=%s)", async (hasLiveRule) => {
    const content = "Always run the smoke test before deploying.";
    const sessionId = "sess-old";
    const id = fingerprintId("lesson", content.toLowerCase());
    const deleted = legacyLesson({ id, content, project: "parsed", deleted: true, sourceIds: [sessionId] });
    await kv.set(KV.lessons, id, deleted);
    await kv.set(KV.sessions, sessionId, { id: sessionId, project: "stored", status: "completed" });
    if (hasLiveRule) {
      await importJsonl({ path: writeSession("other.jsonl", "sess-other", content, "stored") });
      expect(await lessons()).toHaveLength(2);
    }
    const before = structuredClone(await lessons());
    const path = writeSession("old.jsonl", sessionId, content, "parsed");
    expect(await importJsonl({ path })).toMatchObject({ success: true });
    expect(await lessons()).toEqual(before);
    const crystals = await kv.list<Crystal>(KV.crystals);
    expect(crystals.find(c => c.sessionId === sessionId)).toMatchObject({ project: "stored", lessons: [] });
  });

  it("uses the stored session project if the transcript loses its working directory", async () => {
    const content = "Always run the smoke test before deploying.";
    await importJsonl({ path: writeSession("one.jsonl", "sess-one", content, "alpha") });
    const [original] = await lessons();
    await importJsonl({ path: writeSession("one.jsonl", "sess-one", content) });
    expect(await lessons()).toEqual([original]);
    expect(await kv.list<Crystal>(KV.crystals)).toMatchObject([{ project: "alpha", lessons: [original.id] }]);
  });

  it("does not reinforce when a transcript without a session id is re-imported", async () => {
    const path = join(folder, "no-id.jsonl");
    const entry = (uuid: string, role: "user" | "assistant", text: string) => JSON.stringify({
      type: role, uuid, timestamp: "2026-11-01T00:00:00Z",
      message: { role, content: role === "user" ? text : [{ type: "text", text }] },
    });
    writeFileSync(path, [entry("u1", "user", "Please help."), entry("a1", "assistant", "Always run the smoke test before deploying.")].join("\n"));
    await importJsonl({ path });
    await importJsonl({ path });
    const [lesson] = await lessons();
    expect(lesson.reinforcements).toBe(0);
    expect(lesson.confidence).toBe(0.4);
    expect(lesson.sourceIds).toHaveLength(1);
  });

  it("leaves a soft-deleted lesson alone when its source is imported again", async () => {
    const path = writeSession("deleted.jsonl", "sess-del", "Always run the smoke test before deploying.");
    await importJsonl({ path });
    const [lesson] = await lessons();
    const tombstone = { ...lesson, deleted: true };
    await kv.set(KV.lessons, lesson.id, tombstone);
    await importJsonl({ path: writeSession("other.jsonl", "sess-other", "Always run the smoke test before deploying.") });
    expect(await kv.get(KV.lessons, lesson.id)).toEqual(tombstone);
  });
});

function legacyLesson(overrides: Partial<Lesson>): Lesson {
  const createdAt = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  return {
    id: "lesson_legacy",
    content: "never rounded, never paraphrased into vagueness, never",
    context: "",
    confidence: 0.4,
    reinforcements: 225,
    source: "consolidation",
    sourceIds: ["sess-a"],
    tags: ["auto-import"],
    createdAt,
    updatedAt: createdAt,
    lastReinforcedAt: createdAt,
    decayRate: 0.05,
    ...overrides,
  };
}

describe("retiring lessons pinned by the old importer", () => {
  let kv: ReturnType<typeof mockKV>;
  let sdk: ReturnType<typeof mockSdk>;

  beforeEach(() => {
    kv = mockKV();
    sdk = mockSdk();
    registerLessonsFunctions(sdk as never, kv as never);
    registerDiagnosticsFunction(sdk as never, kv as never);
  });

  it("decay sweep retires an unreinforced lesson already sitting at the confidence floor", async () => {
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    await kv.set(KV.lessons, "lesson_floor", legacyLesson({
      id: "lesson_floor", confidence: 0.05, reinforcements: 0, lastDecayedAt: twoWeeksAgo,
    }));
    await kv.set(KV.lessons, "lesson_kept", legacyLesson({
      id: "lesson_kept", confidence: 0.05, reinforcements: 2, lastDecayedAt: twoWeeksAgo,
    }));
    const result = (await sdk.trigger("mem::lesson-decay-sweep", {})) as { softDeleted: number };
    expect(result.softDeleted).toBe(1);
    expect((await kv.get<Lesson>(KV.lessons, "lesson_floor"))?.deleted).toBe(true);
    expect((await kv.get<Lesson>(KV.lessons, "lesson_kept"))?.deleted).toBeUndefined();
  });

  it("diagnose reports pinned fragments and only an explicit lessons heal resets them", async () => {
    await kv.set(KV.lessons, "lesson_legacy", legacyLesson({}));
    await kv.set(KV.lessons, "lesson_clause", legacyLesson({ id: "lesson_clause", content: "always run the smoke test before deploying.", reinforcements: 3 }));
    await kv.set(KV.lessons, "lesson_good", legacyLesson({ id: "lesson_good", content: "Never push to main without a review.", reinforcements: 4 }));
    await kv.set(KV.lessons, "lsn_manual", legacyLesson({ id: "lsn_manual", source: "manual", tags: [], reinforcements: 2 }));

    const diagnosis = (await sdk.trigger("mem::diagnose", { categories: ["lessons"] })) as { checks: DiagnosticCheck[] };
    const warning = diagnosis.checks.find((c) => c.name === "lesson-legacy-fragments");
    expect(warning).toMatchObject({ status: "warn", fixable: true });
    expect(warning?.message).toMatch(/^1 auto-imported lessons/);

    await sdk.trigger("mem::heal", {});
    expect((await kv.get<Lesson>(KV.lessons, "lesson_legacy"))?.reinforcements).toBe(225);

    const dryRun = (await sdk.trigger("mem::heal", { categories: ["lessons"], dryRun: true })) as { fixed: number; details: string[] };
    expect(dryRun.fixed).toBe(1);
    expect(dryRun.details.every((d) => d.startsWith("[dry-run]"))).toBe(true);
    expect((await kv.get<Lesson>(KV.lessons, "lesson_legacy"))?.reinforcements).toBe(225);

    const healed = (await sdk.trigger("mem::heal", { categories: ["lessons"] })) as { fixed: number };
    expect(healed.fixed).toBe(1);
    expect((await kv.get<Lesson>(KV.lessons, "lesson_legacy"))?.reinforcements).toBe(0);
    expect((await kv.get<Lesson>(KV.lessons, "lesson_clause"))?.reinforcements).toBe(3);
    expect((await kv.get<Lesson>(KV.lessons, "lesson_good"))?.reinforcements).toBe(4);
    expect((await kv.get<Lesson>(KV.lessons, "lsn_manual"))?.reinforcements).toBe(2);
    expect((await kv.list<Lesson>(KV.lessons)).some((l) => l.deleted)).toBe(false);

    const audit = (await kv.list(currentAuditScope())) as Array<{ operation: string; targetIds: string[]; details: Record<string, unknown> }>;
    const healRows = audit.filter((row) => row.operation === "heal");
    expect(healRows.map((row) => row.targetIds[0])).toEqual(["lesson_legacy"]);
    expect(healRows[0].details).toMatchObject({ entityType: "lesson", action: "reset-reinforcements" });
  });

  it("diagnose and heal skip lessons whose stored content is not a string", async () => {
    await kv.set(KV.lessons, "lesson_numeric", legacyLesson({ id: "lesson_numeric", content: 42 as unknown as string }));
    const diagnosis = (await sdk.trigger("mem::diagnose", { categories: ["lessons"] })) as { checks: DiagnosticCheck[] };
    expect(diagnosis.checks.some((c) => c.name === "lesson-legacy-fragments")).toBe(false);
    const healed = (await sdk.trigger("mem::heal", { categories: ["lessons"] })) as { fixed: number };
    expect(healed.fixed).toBe(0);
  });

  it("diagnose and heal skip lessons whose stored tags are not an array", async () => {
    await kv.set(KV.lessons, "lesson_tags", legacyLesson({ id: "lesson_tags", tags: 42 as unknown as string[] }));
    const diagnosis = (await sdk.trigger("mem::diagnose", { categories: ["lessons"] })) as { checks: DiagnosticCheck[] };
    expect(diagnosis.checks.some((c) => c.name === "lesson-legacy-fragments")).toBe(false);
    expect(((await sdk.trigger("mem::heal", { categories: ["lessons"] })) as { fixed: number }).fixed).toBe(0);
  });

  it("heal keeps a reinforced lesson that ends in a code span with a question mark", async () => {
    await kv.set(KV.lessons, "lesson_ruby", legacyLesson({ id: "lesson_ruby", content: "Always check the queue with `empty?`", reinforcements: 2 }));
    await sdk.trigger("mem::heal", { categories: ["lessons"] });
    expect((await kv.get<Lesson>(KV.lessons, "lesson_ruby"))?.reinforcements).toBe(2);
  });

  it("decay sweep finalizes retirements even when another lesson fails to load", async () => {
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    await kv.set(KV.lessons, "lesson_floor", legacyLesson({ id: "lesson_floor", confidence: 0.05, reinforcements: 0, lastDecayedAt: twoWeeksAgo }));
    await kv.set(KV.lessons, "lesson_broken", legacyLesson({ id: "lesson_broken", confidence: 0.05, reinforcements: 0, lastDecayedAt: twoWeeksAgo }));
    const get = kv.get;
    kv.get = (async (scope: string, key: string) => {
      if (key === "lesson_broken") throw new Error("read failed");
      return get(scope, key);
    }) as typeof kv.get;
    await expect(sdk.trigger("mem::lesson-decay-sweep", {})).rejects.toThrow("read failed");
    kv.get = get;
    expect((await kv.get<Lesson>(KV.lessons, "lesson_floor"))?.deleted).toBe(true);
    const audit = (await kv.list(currentAuditScope())) as Array<{ targetIds: string[]; details: Record<string, unknown> }>;
    expect(audit.some((row) => row.targetIds[0] === "lesson_floor" && row.details.action === "soft-delete")).toBe(true);
  });

  it("measures decay from the latest of creation, reinforcement and last decay", async () => {
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    await kv.set(KV.lessons, "lesson_fresh", legacyLesson({
      id: "lesson_fresh", content: "Never push to main without a review.", confidence: 0.145, reinforcements: 1,
      lastDecayedAt: twoWeeksAgo, lastReinforcedAt: yesterday,
    }));
    await sdk.trigger("mem::lesson-decay-sweep", {});
    expect((await kv.get<Lesson>(KV.lessons, "lesson_fresh"))?.confidence).toBe(0.145);
  });

  it("does not retire a non-decaying lesson that sits above the floor", async () => {
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    await kv.set(KV.lessons, "lesson_static", legacyLesson({
      id: "lesson_static", content: "Never push to main without a review.", confidence: 0.09, reinforcements: 0, decayRate: 0, lastDecayedAt: twoWeeksAgo,
    }));
    await sdk.trigger("mem::lesson-decay-sweep", {});
    expect((await kv.get<Lesson>(KV.lessons, "lesson_static"))?.deleted).toBeUndefined();
  });

  it("decay sweep removes facets only from the lessons it retires", async () => {
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    await kv.set(KV.lessons, "lesson_floor", legacyLesson({ id: "lesson_floor", confidence: 0.05, reinforcements: 0, lastDecayedAt: twoWeeksAgo }));
    await kv.set(KV.lessons, "lesson_live", legacyLesson({ id: "lesson_live", content: "Never push to main without a review.", confidence: 0.9 }));
    const facet = (id: string, targetId: string) => ({ id, targetId, targetType: "memory", dimension: "topic", value: "x", createdAt: twoWeeksAgo });
    await kv.set(KV.facets, "fct_floor", facet("fct_floor", "lesson_floor"));
    await kv.set(KV.facets, "fct_live", facet("fct_live", "lesson_live"));
    await sdk.trigger("mem::lesson-decay-sweep", {});
    expect(await kv.get(KV.facets, "fct_floor")).toBeNull();
    expect(await kv.get(KV.facets, "fct_live")).not.toBeNull();
  });

  it("does not lose a strengthen that races the decay sweep", async () => {
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    await kv.set(KV.lessons, "lesson_floor", legacyLesson({
      id: "lesson_floor", content: "Never push to main without a review.", confidence: 0.05, reinforcements: 0, lastDecayedAt: twoWeeksAgo,
    }));
    const [, strengthened] = (await Promise.all([
      sdk.trigger("mem::lesson-decay-sweep", {}),
      sdk.trigger("mem::lesson-strengthen", { lessonId: "lesson_floor" }),
    ])) as [unknown, { success: boolean }];
    const lesson = await kv.get<Lesson>(KV.lessons, "lesson_floor");
    expect(strengthened.success).toBe(!lesson?.deleted);
    if (strengthened.success) expect(lesson?.reinforcements).toBe(1);
  });

  it("does not resurrect a lesson deleted while heal runs", async () => {
    await kv.set(KV.lessons, "lesson_legacy", legacyLesson({}));
    await Promise.all([
      sdk.trigger("mem::heal", { categories: ["lessons"] }),
      sdk.trigger("mem::lesson-delete", { lessonId: "lesson_legacy" }),
    ]);
    expect((await kv.get<Lesson>(KV.lessons, "lesson_legacy"))?.deleted).toBe(true);
  });

  it("lets a healed fragment decay out through the normal sweep", async () => {
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    await kv.set(KV.lessons, "lesson_legacy", legacyLesson({ confidence: 0.05, lastDecayedAt: twoWeeksAgo }));
    await sdk.trigger("mem::lesson-decay-sweep", {});
    expect((await kv.get<Lesson>(KV.lessons, "lesson_legacy"))?.deleted).toBeUndefined();
    await sdk.trigger("mem::heal", { categories: ["lessons"] });
    await sdk.trigger("mem::lesson-decay-sweep", {});
    expect((await kv.get<Lesson>(KV.lessons, "lesson_legacy"))?.deleted).toBe(true);
  });
});
