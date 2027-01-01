import "server-only";
import { SETUP_API } from "./agent-guides";
import { comparisonSummary, reportPath, retrievalMarkdown } from "./retrieval";
import { answerAnchor, benchmarks, displayScore } from "./benchmark-scores";
import answers from "@/public/longmemeval-answers.json";
import study from "@/public/multi-hop-evidence.json";
import runs from "@/public/benchmark-runs.json";
import { COMPETITORS } from "./compare";
import { BUYING_GUIDES, buyingGuidePath, getBuyingGuide } from "./buying-guides";
import {
  AGENTS,
  AGENT_INSTALL_PROMPT,
  agentCommand,
  agentPath,
  CLI_BIN,
  CONTACT_URL,
  FAQ,
  GATE_SCENARIOS,
  GLOBAL_INSTALL_CMD,
  IMPORT_FILES,
  importPreview,
  INSTALL_CMD,
  NPM_PACKAGE,
  REPO_URL,
  SECURITY_POLICY_URL,
  SITE_URL,
  SKILLS_CMD,
  src,
} from "./site";
import { MCP_JSON, MCP_SETUP } from "./rest";
import { EVALUATION, evaluationProse, percent } from "./bench";
import { getProjectMeta, publishedVersion } from "./meta";
import { FEED_PATH, POSTS, RESEARCH_CATALOG, longDate, postUrl } from "./research";

const SKILLS = `Run \`${SKILLS_CMD}\` to choose skills for your connected agent. Hermes, OpenClaw, Pi and Oh My Pi already include them through their native connectors.`;

const IMPORTS = `[File imports](${src.importGuide}) require AgentMemory 0.9.39 or later. Install or update with \`${GLOBAL_INSTALL_CMD}\` and check \`agentmemory --version\`. Preview one local file offline using \`${importPreview(IMPORT_FILES[0].examples[0])}\`. Replace the format, path and project. Review the filtered text privately with the user. Without selection flags, removing \`--dry-run\` saves every candidate. Edit a copy of the file or select a range with \`--offset\` and \`--limit\`. Preview again. To save that selection, remove \`--dry-run\` and pass the reviewed \`previewId\` with \`--expect-preview\`. The CLI stops if the selection changed. Configured cloud embeddings can send text to a provider. Use \`--require-on-device\` with a matching server build to restrict indexing during import to keyword search or local embeddings.`;

const REPLAY = `[Choose an import path](${src.imports}). Use \`agentmemory import-jsonl\` to replay Claude Code sessions. The file importer copies current memory text from an AgentMemory backup. Restore the backup with authenticated \`POST /agentmemory/import\`.`;

const ENTIRE = `[Entire imports](${src.entire}) require AgentMemory 0.9.39 or later, Git and the Entire CLI. Run \`agentmemory import entire --dry-run\` in a repository with Entire checkpoints. Review the preview privately. Entire may fetch data from its remote. Check the local server's embedding provider with \`agentmemory status\` before saving selected checkpoints as project memories.`;

const WORKSPACE = `For [private and team workspaces](${REPO_URL}/blob/main/docs/workspaces.md), use a separate bearer token per client at \`/agentmemory/workspace\` or \`/agentmemory/workspace/mcp\`. For MCP over stdio, set \`AGENTMEMORY_URL\` and \`AGENTMEMORY_WORKSPACE_TOKEN\`. Use HTTPS outside loopback. Use \`workspace_export\` and \`workspace_forget\` for workspace records.`;

const SUMMARY =
  "agentmemory is open-source persistent memory for AI agents. Save project decisions and recall them across sessions over MCP or HTTP. The server runs locally by default without an account or a model key. You can also host it on your infrastructure for cloud agents. It is licensed Apache-2.0.";

const comparison = comparisonSummary + " [Results](" + SITE_URL + "/benchmarks#retrieval) · [Counts and revisions](" + SITE_URL + reportPath + ").";
const retrievalReport = `[Top-five retrieval coverage including LongMemEval-S](${SITE_URL}/benchmarks#retrieval-report) and [search latency, CPU and memory](${SITE_URL}/benchmarks#search-performance) · [Download results and revisions](${SITE_URL}/retrieval-report.json)`;
const answerReport = [
  `[LongMemEval-S answer accuracy](${SITE_URL}/benchmarks#${answerAnchor}) · ${answers.correct} of ${answers.questions} correct (${(100 * answers.accuracy).toFixed(1)}%).`,
  `In this custom run, AgentMemory selected excerpts from the top ${answers.k} BM25 sessions. ${answers.reader} answered and ${answers.judge} graded the answers.`,
  `Input averaged ${Math.round(answers.prompt.mean).toLocaleString("en-US")} tokens (${answers.prompt.tokenizer}). The provider reported ${Math.round(answers.readerPromptTokens / answers.questions).toLocaleString("en-US")} input tokens per question for the reader.`,
  `[Results and method](${SITE_URL}/longmemeval-answers.json)`,
].join(" ");
const { primary, readerTokens } = study;
const coverage = primary.budgets.find((b) => b.tokens === readerTokens)!;
const multiHop = [
  `[HotpotQA at ${readerTokens} tokens](${SITE_URL}/benchmarks#multi-hop) · ${study.date}. AgentMemory’s opt-in passage evaluator included every supporting sentence for ${coverage.after} of ${primary.n} questions (${100 * coverage.after / primary.n}%), up from ${coverage.before}. Default search is unchanged.`,
  "",
  "We also measured exact answers on the same questions after updating the selector and reader instructions.",
  "",
  ...primary.readers.map((r) => `- ${r.name} went from ${r.before} to ${r.after} of ${primary.n}.`),
  "",
  "The [interactive tables](" + SITE_URL + "/benchmarks#multi-hop) show exact answers, full input sizes and estimated API costs at 128, 200 and 400 evidence tokens. Qwen3 0.6B and 1.7B ran locally with two prompts. GPT-4.1 mini and Claude Haiku 4.5 used a different 200-question sample.",
  "",
  `[Read the study](${SITE_URL}/research/multi-hop-evidence) or [download paired results and revisions](${SITE_URL}/multi-hop-evidence.json).`,
].join("\n");

export function comparisonIndexMarkdown(): string {
  return [
    "# Compare AI memory tools", "",
    "## Buying guides", "",
    ...BUYING_GUIDES.map((guide) => `- [AgentMemory vs ${guide.name}](${SITE_URL}${buyingGuidePath(guide.slug)}): ${guide.title}`),
    "", retrievalMarkdown(SITE_URL), "",
    "## Full comparison directory", "",
    ...COMPETITORS.map((tool) => `- [AgentMemory vs ${tool.name}](${SITE_URL}${buyingGuidePath(tool.slug)}): ${tool.focus}`),
    "",
  ].join("\n");
}

export function benchmarkMarkdown(): string {
  return [
    "# AgentMemory benchmarks",
    "",
    retrievalMarkdown(SITE_URL),
    "",
    retrievalReport,
    "",
    answerReport,
    "",
    multiHop,
    "",
    runs.scope,
    "Compare methods only within the same question set. Execution checks use simulated answers.",
    "See the [cross-tool retrieval tests](" + SITE_URL + "/vs) and [local comparison data](" + SITE_URL + "/comparison-runs.json) for LoCoMo and HotpotQA.",
    "",
    "## Graded results",
    "",
    ...benchmarks.flatMap(suite => {
      const { run } = suite;
      if (!run) return [];
      return [`- ${suite.name} · ${suite.metric} · ${displayScore(suite, run.score)} · ${run.summary} · ${run.protocol}`];
    }),
    "",
    "[Scoring protocols and receipt hashes](" + SITE_URL + "/benchmark-grades.json)",
    "",
    ...runs.suites.flatMap((suite) => [
      "## " + suite.name + " · " + suite.kind,
      "",
      suite.method,
      "",
      ...suite.views.map((view) => {
        const results = suite.rows.map(({ label }, i) => {
          const value = view.values[i];
          if (suite.mode === "check") return label + " " + value + " prepared";
          const ratio = suite.mode === "mean" ? value : value / view.n;
          return label + " " + (100 * ratio).toFixed(2) + "%";
        });
        return "- [" + view.label + "](" + SITE_URL + "/benchmarks#" + suite.id + "/" + view.id + ") · " +
          view.metric + " · " + view.n + " " + view.unit + " · " + results.join(", ");
      }),
      "",
    ]),
    "[Download the results and source revisions](" + SITE_URL + "/benchmark-runs.json)",
    "",
  ].join("\n");
}

export async function llmsTxt(): Promise<string> {
  const version = await publishedVersion();
  return [
    "# agentmemory",
    "",
    `> ${SUMMARY}`,
    "",
    comparison,
    "",
    `Current version: ${version}. Install: \`${INSTALL_CMD}\`.`,
    "",
    "**When to use agentmemory**",
    "",
    "- A coding agent should remember decisions, fixes, conventions and file history from earlier sessions instead of starting from an empty context.",
    "- Several agents on one machine (for example Claude Code, Codex CLI and Grok Build) should share one memory.",
    "- For local search without a model key, use the default keyword index. Set `EMBEDDING_PROVIDER=local` for on-device semantic recall. Remote storage and model providers receive the data they process.",
    "- Not a fit when you need a hosted memory API: agentmemory has no hosted tier, so the user runs the server.",
    "",
    "**How an agent should use it**",
    "",
    `- CLI: the official \`${CLI_BIN}\` CLI is published on npm as [${NPM_PACKAGE}](${src.npm}). \`${INSTALL_CMD}\` starts the server (REST and MCP HTTP on 127.0.0.1:3111, viewer on 3113). For a permanent \`${CLI_BIN}\` command run \`${GLOBAL_INSTALL_CMD}\`. Wire an agent with \`${CLI_BIN} connect <agent>\`, check health with \`${CLI_BIN} status\` and \`${CLI_BIN} doctor\`. Requires Node.js 20 or newer.`,
    "- MCP: add the `@agentmemory/mcp` server (`npx -y @agentmemory/mcp`). Save with `memory_save` or `memory_lesson_save`; recall with `memory_smart_search`, `memory_recall` or `memory_lesson_recall`; list past work with `memory_sessions`.",
    `- Personal REST: call \`http://localhost:3111/agentmemory\` routes with \`Authorization: Bearer <secret>\`, where the secret is \`AGENTMEMORY_SECRET\` or the file \`~/.agentmemory/secret\`. For example \`POST /agentmemory/remember\` saves and \`POST /agentmemory/smart-search\` searches. The OpenAPI 3.1 description is at ${SITE_URL}/openapi.json. Only your own server can access your memories.`,
    `- ${WORKSPACE}`,
    `- ${SKILLS}`,
    `- ${IMPORTS}`,
    `- ${REPLAY}`,
    `- ${ENTIRE}`,
    `- Step-by-step install runbook for agents: ${REPO_URL}/blob/main/INSTALL_FOR_AGENTS.md`,
    "",
    `Contact: open a GitHub issue at ${CONTACT_URL}. Report vulnerabilities privately as described in ${SECURITY_POLICY_URL}.`,
    "",
    "## Pages",
    "",
    `- [Integration catalog](${SITE_URL}/agents.json) for exact setup commands, configuration and plugin alternatives. [Markdown directory](${SITE_URL}/agents.md).`,
    `- [Agent setup guides](${SITE_URL}/agents) for ${AGENTS.length} agents and clients, including Grok Build and Antigravity CLI`,
    `- [Home](${SITE_URL}/): what agentmemory does and how it works`,
    `- [HotpotQA evidence and exact answers](${SITE_URL}/benchmarks#multi-hop) with [paired results](${SITE_URL}/multi-hop-evidence.json)`,
    "- " + retrievalReport,
    "- " + answerReport,
    `- [Benchmarks](${SITE_URL}/benchmarks) with local results and [source revisions](${SITE_URL}/benchmark-runs.json)`,
    `- [Research](${SITE_URL}/research) · [Markdown](${SITE_URL}/research.md) · [JSON index with findings, limits and section links](${SITE_URL}${RESEARCH_CATALOG})`,
    ...POSTS.map((p) => `- [${p.title}](${postUrl(p)}.md) (${p.date}): ${p.dek}`),
    `- [Security](${SITE_URL}/security): what runs where, auth, and how to report a vulnerability`,
    `- [Privacy](${SITE_URL}/privacy): what is stored and what leaves the machine`,
    `- [Changelog](${SITE_URL}/changelog): every release`,
    `- [About](${SITE_URL}/about): who builds agentmemory, license and where the code lives`,
    `- [Contact](${SITE_URL}/contact): how to reach the maintainers`,
    `- [Compare](${SITE_URL}/vs): buying guides, local retrieval on LoCoMo and HotpotQA, and historical results`,
    ...COMPETITORS.map((c) => {
      const guide = getBuyingGuide(c.slug);
      return `- [agentmemory vs ${c.name}](${SITE_URL}${buyingGuidePath(c.slug)})${guide ? `: ${guide.title}` : ""}`;
    }),
    "",
    "## Agent setup",
    "",
    ...AGENTS.map((a) => `- [${a.name}](${SITE_URL}${agentPath(a)}.md): ${a.detail}`),
    "",
    "## API",
    "",
    SETUP_API,
    `- [OpenAPI 3.1 description](${SITE_URL}/openapi.json): the local REST API of a self-hosted agentmemory server (default http://localhost:3111)`,
    `- [API catalog](${SITE_URL}/.well-known/api-catalog): RFC 9727 linkset pointing at the OpenAPI description`,
    "",
    "## Docs",
    "",
    `- [Documentation](${SITE_URL}/docs)`,
    `- [README](${REPO_URL}/blob/main/README.md): full reference, configuration and API`,
    `- [INSTALL_FOR_AGENTS.md](${REPO_URL}/blob/main/INSTALL_FOR_AGENTS.md): step-by-step install instructions written for coding agents`,
    "",
    "## Optional",
    "",
    `- [llms-full.txt](${SITE_URL}/llms-full.txt): installation, operation, benchmarks and client setup as plain text`,
    `- [Source code](${REPO_URL})`,
    `- [npm package](${src.npm}): \`${CLI_BIN}\` CLI`,
    "",
  ].join("\n");
}

export async function homeMarkdown(): Promise<string> {
  const [, ...rest] = (await llmsFullTxt()).split("\n");
  return [
    "# agentmemory: persistent memory for AI coding agents",
    ...rest,
    `HTML version: ${SITE_URL}/. Index for agents: ${SITE_URL}/llms.txt. Contact: ${CONTACT_URL}`,
    "",
  ].join("\n");
}

export async function llmsFullTxt(): Promise<string> {
  const m = getProjectMeta();
  const version = await publishedVersion();
  const summary = evaluationProse();
  const plugins = AGENTS.filter((a) => a.support === "plugin");
  const others = AGENTS.filter((a) => a.support !== "plugin");
  const agentLine = (a: (typeof AGENTS)[number]) => {
    const command = agentCommand(a);
    const plugin = a.plugin ? ` ${a.plugin.note} \`${a.plugin.install}\`` : "";
    const setup = command ? ` ${a.plugin ? "Alternatively, for MCP only" : "Run"} \`${command}\`` : "";
    return `- [${a.name}](${SITE_URL}${agentPath(a)}): ${a.detail}${plugin}${setup}`;
  };
  return [
    "# agentmemory",
    "",
    SUMMARY,
    "",
    comparison,
    "",
    `Version ${version}. ${m.skills} skills, ${m.hooks} capture hooks, ${m.restEndpoints} REST endpoints, ${m.testCases} test cases in the suite. Website: ${SITE_URL}. Source: ${REPO_URL}.`,
    "",
    "## Install",
    "",
    SETUP_API,
    "",
    "Requires Node.js 20 or newer.",
    "",
    `1. Run \`${INSTALL_CMD}\` in a terminal. On first run, choose which agents to connect and confirm. The server listens on port 3111 and the viewer on 3113. Restart your agent.`,
    `2. Check the [setup directory](${SITE_URL}/agents) or [machine-readable catalog](${SITE_URL}/agents.json). For clients with a connector, use \`${INSTALL_CMD} connect <agent>\`. Automatic capture requires a supported integration, plugin or hooks.`,
    `3. ${SKILLS}`,
    `4. Verify the active connection with \`tools/list\`. The personal daemon advertises ${m.defaultTools} tools by default, ${m.coreTools} in core mode and ${m.mcpTools} with all tools and slots enabled. A separate workspace connection lists ${m.workspaceTools} tools. See [the workspace skill](${REPO_URL}/blob/main/plugin/skills/agentmemory-workspaces/SKILL.md).`,
    `Or give your coding agent this setup prompt instead: "${AGENT_INSTALL_PROMPT}"`,
    "",
    MCP_SETUP + " The MCP server connects to http://localhost:3111 by default.",
    "",
    "```json",
    MCP_JSON,
    "```",
    "",
    "## Operate",
    "",
    `These examples assume a global CLI install (\`${GLOBAL_INSTALL_CMD}\`). Otherwise replace \`agentmemory\` with \`${INSTALL_CMD}\`.`,
    "",
    "- `agentmemory demo --serve` seeds sample sessions, shows recall and stops the server it started.",
    "- `agentmemory doctor` finds configuration problems and offers a fix for each one.",
    "- `agentmemory status` reports health, memory count and feature flags.",
    "- `agentmemory stop` stops the runtime. Back up the store before uninstalling. Use `agentmemory remove --keep-data` to retain data and review the plan before confirming.",
    "- Local keyword recall needs no API key. LLMs and embeddings are opt-in. Check `AGENTMEMORY_LLM_PROVIDER`, `AGENTMEMORY_ALLOW_AGENT_SDK` and `EMBEDDING_PROVIDER` before sending sensitive data.",
    `- Run it as a background service with the systemd and launchd recipes in ${SITE_URL}/docs/deployment.`,
    "",
    "## Import history",
    "",
    IMPORTS,
    "",
    "Use `agentmemory import <source> <file> --project <name> --dry-run --json` with a supported format. For conversations, review the user's messages for questions and outdated requests. File imports skip duplicate filtered text in the same project and agent scope. Match AGENT_ID to the isolated server before previewing.",
    "",
    ...IMPORT_FILES.flatMap(({ group, examples }) => [
      "### " + group,
      "",
      ...examples.map((example) => `- ${example.name} · \`${importPreview(example)}\``),
      "",
    ]),
    "### Session Replay and backup restore",
    "",
    REPLAY,
    "",
    "### Entire checkpoints",
    "",
    ENTIRE,
    "",
    "With the user's approval, use `agentmemory import entire --checkpoint <full-id>` for one checkpoint. A configured cloud embedding provider can receive filtered text. Use `--require-on-device` here too for on-device indexing. Check Memories for the saved record and verify search separately.",
    "",
    "## How it works",
    "",
    "1. Capture. Native plugins and supported hooks capture events allowed by the host and capture settings. Run `agentmemory capture` to check the local spool and server inbox. MCP-only clients can save explicitly.",
    "2. Store. By default, each event becomes an observation in the local data directory: the tool, the file, a bounded copy of the output, and the session it came from. The data directory is ~/Library/Application Support/agentmemory on macOS, $XDG_DATA_HOME/agentmemory or ~/.local/share/agentmemory on Linux, and %APPDATA%\\agentmemory on Windows; AGENTMEMORY_DATA_DIR overrides it. A configured Redis backend stores records in Redis instead.",
    "3. Index. BM25 indexes keywords by default. Optional local or remote embeddings add vector retrieval.",
    "4. Summarize. A configured language model can summarize new observations incrementally. Optional consolidation creates source-linked memories.",
    "5. Recall. Connected integrations retrieve context when injection is enabled. MCP and REST also support explicit recall.",
    "",
    "## Agents",
    "",
    `Native integrations (${plugins.length}): automatic capture requires supported hooks or a capture plugin. Install only one MCP connection per client.`,
    "",
    ...plugins.map(agentLine),
    "",
    `MCP and REST (${others.length}):`,
    "",
    ...others.map(agentLine),
    "",
    "## Performance",
    "",
    "- State reads page through keys, and the worker transport limit is 64 MiB, so memory scopes larger than 64 MiB keep loading (0.9.33).",
    "- Saved memories are no longer capped at three per search; keyword and vector search each pass at least 40 candidates into fusion (0.9.33).",
    "- The MCP shim waits 190 s for proxied calls, past the 180 s server limit, so long consolidate and reflect calls finish (0.9.33).",
    "- Summaries are incremental, and graph enrichment has a 500 ms budget before keyword and vector results return without it (0.9.31).",
    "",
    retrievalMarkdown(SITE_URL),
    "",
    "## Benchmark studies",
    "",
    retrievalReport,
    "",
    answerReport,
    "",
    multiHop,
    "",
    `See the [local development runs](${SITE_URL}/benchmarks) and [aggregate results](${SITE_URL}/benchmark-runs.json). Compare [local memory tools](${SITE_URL}/vs) using [evidence coverage](${SITE_URL}/comparison-runs.json).`,
    "",
    "### Earlier retrieval evaluation, 28 October 2026",
    "",
    summary.longmemeval,
    `BM25 component strict recall-all@5 ${percent(EVALUATION.longmemeval.byAdapter["agentmemory-bm25-component"].recallAll)}; grep ${percent(EVALUATION.longmemeval.byAdapter.grep.recallAll)}. Unanswerable questions are excluded from retrieval metrics.`,
    summary.multiSession,
    "The metric requires every gold source among five distinct sessions. This component run excludes the daemon, embeddings, compression and answer generation. It is not a competitor ranking or release-to-release speed comparison.",
    summary.coding,
    `Methodology and receipts: ${src.longmemeval}`,
    "",
    "Release gate: every publish installs the packed package and runs these scenarios against it:",
    "",
    ...GATE_SCENARIOS.map((g) => `- ${g.id}: ${g.what}`),
    "",
    "## Research",
    "",
    `[Research index](${SITE_URL}/research.md) · [Article metadata, evidence and scope](${SITE_URL}${RESEARCH_CATALOG}) · [RSS](${SITE_URL}${FEED_PATH})`,
    "",
    ...POSTS.map((p) => `- [${p.title}](${postUrl(p)}.md) (${longDate(p.date)}): ${p.dek} ${p.brief.limit}`),
    "",
    "## Privacy and security",
    "",
    "- Memories and captured activity are stored in the local data directory by default (~/Library/Application Support/agentmemory on macOS, $XDG_DATA_HOME/agentmemory or ~/.local/share/agentmemory on Linux, %APPDATA%\\agentmemory on Windows). ~/.agentmemory holds configuration and the generated secret. There is no account, no hosted service and no telemetry.",
    "- Memory text stays local with local storage and keyless search or local models. Keyless search does not guarantee local storage: a configured remote Redis backend stores memory records remotely. Configured remote services receive the text they process. Installation, updates and first-use model downloads need network access.",
    `- ${WORKSPACE}`,
    "- The personal REST API requires a bearer token by default. A secret is generated into ~/.agentmemory/secret on first start when AGENTMEMORY_SECRET is unset.",
    "- The CLI's local REST and viewer listeners bind to 127.0.0.1 by default; the engine WebSocket is internal runtime traffic.",
    `- Report vulnerabilities privately using the channels in ${REPO_URL}/blob/main/SECURITY.md. Use the email fallback if private reporting is unavailable.`,
    "",
    "## FAQ",
    "",
    ...FAQ.flatMap((f) => [`### ${f.q}`, "", f.a, ""]),
    "## Links",
    "",
    `- Benchmarks: ${SITE_URL}/benchmarks`,
    `- Research: ${SITE_URL}/research`,
    `- Security: ${SITE_URL}/security`,
    `- Privacy: ${SITE_URL}/privacy`,
    `- Changelog: ${SITE_URL}/changelog`,
    `- About: ${SITE_URL}/about`,
    `- Contact: ${SITE_URL}/contact`,
    `- OpenAPI: ${SITE_URL}/openapi.json`,
    `- Compare: ${SITE_URL}/vs`,
    ...BUYING_GUIDES.map((guide) => `- [AgentMemory vs ${guide.name}](${SITE_URL}${buyingGuidePath(guide.slug)}): ${guide.title}`),
    `- Docs: ${SITE_URL}/docs`,
    `- npm: ${src.npm}`,
    "",
  ].join("\n");
}
