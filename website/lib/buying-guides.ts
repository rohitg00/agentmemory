import { REPO_URL, SITE_URL } from "./site";

export const BUYING_GUIDES_CHECKED_ON = "2026-12-18";
export const BUYING_GUIDES_AUTHOR = "AgentMemory project";

type Claim = { text: string; url: string };
type Workflow = { setup: Claim; shell?: string; prompt?: string; result: string };
type Side = {
  plan: string;
  release: Claim;
  workflow: Workflow;
  decisions: Record<(typeof DECISIONS)[number], Claim>;
  cost: Claim;
};
type Guide = {
  slug: string;
  name: string;
  title: string;
  chooseUs: string;
  chooseThem: string;
  stay: string;
  workload: string;
  agentmemoryCost?: Claim;
  peer: Side;
  migration: Claim[];
};

const commit = REPO_URL + "/blob/7734cfec";
const install = commit + "/INSTALL_FOR_AGENTS.md#7-verify-save-recall-and-restart-persistence";
const backup = commit + "/docs/reliability/state-storage.md#moving-between-backends";
const bridge = commit + "/README.md#key-capabilities";
const memDocs = "https://docs.mem0.ai";
const memPricing = memDocs + "/platform/pricing";
const superDocs = "https://supermemory.ai/docs";
const superBilling = superDocs + "/overview/billing";
const claudeDocs = "https://code.claude.com/docs/en";
const claudeMemory = claudeDocs + "/memory";
const claudePricing = "https://claude.com/pricing";
const claim = (text: string, url: string): Claim => ({ text, url });

export const DECISIONS = ["Integrations", "Deployment", "Usage limits", "Permissions", "Data export", "Support"] as const;
export const JOB_INPUT = "For Atlas exports, retry HTTP 429 after 30 seconds.";
export const JOB_QUERY = "Atlas exports retry";
export const BUYING_GUIDES_METHOD = "We built AgentMemory 0.9.37 from checkout 7734cfec and ran the two REST calls against a disposable local store without a model key. Competitor examples and all plan, pricing and capability claims are documented only; we did not purchase or run competitor plans. The examples test one handoff, not ranking quality or production capacity.";
export const BUYING_GUIDES_MAINTENANCE = "When a source changes, revisit the affected claim, example and cost calculation before updating the check date.";

export const LOCAL_SIDE: Side = {
  plan: "AgentMemory self-hosted · 0.9.37 source build",
  release: claim("0.9.37 checkout 7734cfec", commit + "/CHANGELOG.md"),
  workflow: {
    setup: claim("On a disposable machine, start the package locally; then read that instance’s generated secret and run the two requests in a terminal. No model provider is needed for keyword recall.", install),
    shell: `CI=1 npx -y @agentmemory/agentmemory@0.9.37 < /dev/null
export AGENTMEMORY_SECRET="$(<"$HOME/.agentmemory/secret")"
local_api=http://127.0.0.1:3111/agentmemory

curl -fsS "$local_api/remember" \\
  -H "Authorization: Bearer $AGENTMEMORY_SECRET" \\
  -H "Content-Type: application/json" \\
  -d '{"project":"atlas","content":"${JOB_INPUT}"}'
curl -fsS "$local_api/smart-search" \\
  -H "Authorization: Bearer $AGENTMEMORY_SECRET" \\
  -H "Content-Type: application/json" \\
  -d '{"project":"atlas","query":"${JOB_QUERY}","limit":5}'`,
    result: "Observed: HTTP 201 saved a memory; HTTP 200 returned the note as a result title with an obsId matching the saved memory ID.",
  },
  decisions: {
    Integrations: claim("Agent hooks and MCP where supported; authenticated REST for application code. Connector coverage depends on your client.", SITE_URL + "/agents"),
    Deployment: claim("Runs on your machine or infrastructure. File-backed state by default; Redis is optional.", commit + "/docs/reliability/state-storage.md"),
    "Usage limits": claim("No subscription quota on self-hosted requests. Smart search returns up to 100 hits per request; size the machine and storage yourself.", commit + "/src/functions/smart-search.ts#L199"),
    Permissions: claim("Personal REST uses a server secret; the project filter is not a tenant credential. The separate workspace API supports per-client credentials and private or team records.", commit + "/docs/workspaces.md"),
    "Data export": claim("Authenticated JSON export and import for supported memory and session collections, with pagination. Back up credentials and operational state separately.", backup),
    Support: claim("Public project issue tracker. No purchased support assumed in this setup.", REPO_URL + "/issues"),
  },
  cost: claim("1 existing machine × $0 in new hosting + $0 license + $0 provider calls in keyword-only mode = $0 incremental cash per month. This excludes electricity, backups and operator time; a new host would cost extra.", commit + "/README.md#search"),
};

export const BUYING_GUIDES: Guide[] = [
  {
    slug: "mem0",
    name: "Mem0",
    title: "Project handoffs or per-user memory in your app?",
    chooseUs: "Choose AgentMemory when developers need to hand decisions between coding agents and keep searchable history on infrastructure they control.",
    chooseThem: "Choose Mem0 Platform when your app already knows which end user is speaking and you want a managed API that extracts and retrieves that user’s memories.",
    stay: "Switching probably isn’t worth it if your product already gets the right facts back per user and cross-agent coding handoffs aren’t a problem.",
    workload: "One maintainer, one scope, one 30-day month: 1,000 short notes and 1,000 searches. No new hardware, no optional enterprise features; USD before tax.",
    peer: {
      plan: "Mem0 Platform Free · hosted API v3",
      release: claim("Platform release notes, including the December 4 change to search defaults", memDocs + "/changelog/platform"),
      workflow: {
        setup: claim("Create a Platform API key and set MEM0_API_KEY. Use a disposable user ID. The verbatim write below is synchronous; the default inferred write is asynchronous.", memDocs + "/api-reference/memory/add-memories"),
        shell: `mem0=https://api.mem0.ai
curl -fsS "$mem0/v3/memories/add/" \\
  -H "Authorization: Token $MEM0_API_KEY" -H "Content-Type: application/json" \\
  -d '{"user_id":"atlas-demo","infer":false,"messages":[{"role":"user","content":"${JOB_INPUT}"}]}'
curl -fsS "$mem0/v3/memories/search/" \\
  -H "Authorization: Token $MEM0_API_KEY" -H "Content-Type: application/json" \\
  -d '{"filters":{"user_id":"atlas-demo"},"query":"${JOB_QUERY}","top_k":5}'`,
        result: "Expected: a ranked memory result scoped to atlas-demo containing the supplied retry policy. infer:false stores the note as written rather than testing extraction.",
      },
      decisions: {
        Integrations: claim("Call the managed API from your app with REST or the Python or JavaScript SDK; supply a stable user ID.", memDocs + "/platform/quickstart"),
        Deployment: claim("The Platform here is hosted by Mem0. A separate open-source library and self-hosted server are available but not priced in this example.", memDocs + "/open-source/overview"),
        "Usage limits": claim("Free: 10,000 adds and 1,000 retrievals in month one. After 30 days, new adds need your own LLM key; with it, 50,000 adds and 10,000 retrievals per month are included.", memPricing),
        Permissions: claim("Organization and project membership controls access; use a project-specific key. An application user_id search filter is not an end-user credential.", memDocs + "/api-reference/organizations-projects"),
        "Data export": claim("Page through the v3 Get Memories API with entity filters. Preserve original app messages separately if you need them for a replay.", memDocs + "/api-reference/memory/get-memories"),
        Support: claim("Community on Free. Private Slack and an SLA are listed on Custom.", "https://mem0.ai/pricing"),
      },
      cost: claim("First 30 days: $0 subscription + $0 model calls on Free, at 1,000 adds and 1,000 retrievals. Later: $0 Mem0 charge at this volume, but enable your own LLM key to keep writing. For 1,000 inferred adds Mem0 estimates $3.55–$5.34 in provider charges on its recommended models; that is not a quote or the cost of the verbatim probe. Above the included limits, usage-based billing is opt-in with a spending cap.", memPricing),
    },
    migration: [
      claim("Move reviewed facts, not assumed equivalences: page through Mem0 records and map user IDs to intentional project or workspace scopes before saving to AgentMemory. In the other direction, extract selected notes from the JSON backup and map them to Mem0 entity IDs.", backup),
      claim("Rebuild write and recall calls, replace keys on the destination, and retain source transcripts and version history separately. In a test copy, check corrected facts, deletion and that a second user or project gets no unintended results before cutting over.", memDocs + "/api-reference/memory/search-memories"),
    ],
  },
  {
    slug: "supermemory",
    name: "Supermemory",
    title: "Recall a coding decision or search your team’s source documents?",
    chooseUs: "Choose AgentMemory when the decisions live in coding sessions and you want one local history across your supported agents.",
    chooseThem: "Choose hosted Supermemory when a document or conversation should be searchable in your app, particularly when sources like Google Drive or Notion need syncing (Pro or above).",
    stay: "Switching probably isn’t worth it if your existing system already indexes the source of truth and you don’t need the other kind of capture.",
    workload: "One maintainer, one namespace or project, one month: 100,000 new billable plain-text memory tokens and 10,000 searches, no connectors or optional operations. On AgentMemory, save the same source text as notes on an existing machine. USD before tax.",
    peer: {
      plan: "Supermemory Free · hosted API v5",
      release: claim("v5 migration and cutoff notes", superDocs + "/migration/api-v5"),
      workflow: {
        setup: claim("Create a developer-console API key; in a scratch Node project run npm install supermemory@5.0.2 and set SUPERMEMORY_API_KEY. Save the example as probe.mjs and run node probe.mjs.", superDocs + "/quickstart"),
        shell: `import { Supermemory } from "supermemory";
const client = new Supermemory({ apiKey: process.env.SUPERMEMORY_API_KEY });
const ns = "atlas-demo";
const write = await client.add(ns, {
  id: "atlas-retry-note",
  content: "${JOB_INPUT}",
});
console.log(write.id, write.status);
for (let attempt = 0; attempt < 30; attempt++) {
  const doc = await client.documents.get(ns, write.id);
  if (doc.system.status === "failed") throw new Error("Indexing failed");
  if (doc.system.status === "done") {
    const hits = await client.search(ns, {
      query: "${JOB_QUERY}", searchMode: "chunks", limit: 5,
    });
    console.log(hits.results);
    break;
  }
  if (attempt === 29) throw new Error("Still indexing; check document status");
  await new Promise(resolve => setTimeout(resolve, 2000));
}`,
        result: "Expected: a chunk containing the retry note in the atlas-demo namespace. This checks source-text search, not profile or graph quality.",
      },
      decisions: {
        Integrations: claim("REST, SDKs and coding plugins on Free. Drive, OneDrive, Notion and Granola connectors require Pro or above; Gmail requires Max or above.", superBilling),
        Deployment: claim("This example uses the hosted API. Supermemory Local is a separate server with its own setup and limits; do not assume cloud connector parity.", superDocs + "/self-hosting/overview"),
        "Usage limits": claim("Free includes $5 of shared monthly credits; memory and searches draw on the same balance. No paid top-ups on Free.", superBilling),
        Permissions: claim("Bearer keys can be scoped to namespaces and restricted to read or write; the Scale price list adds per-tag team access.", superDocs + "/authentication"),
        "Data export": claim("Use v5 resource lists to page documents, chunks or memories. Request include.content for extracted document text; keep original files separately.", superDocs + "/v5/api-reference/content-management/list-resources"),
        Support: claim("Pro advertises priority support, Scale dedicated support and Enterprise an uptime SLA.", "https://supermemory.ai/pricing/"),
      },
      cost: claim("100,000 × $0.000005 for plain-text Memory + 10,000 × $0.000005 for searches = $0.55 in credits. Free supplies $5 each month, so pay $0 in this example. Free cannot buy top-ups; if it runs out, wait for reset or upgrade. Pro is $19/month with $20 in credits and optional top-ups.", superBilling),
    },
    migration: [
      claim("Keep original documents and project-to-namespace mappings. Page out extracted text and review derived memories; re-ingest chosen material, not an assumed portable graph. From AgentMemory, export selected JSON records and turn them into text with source IDs retained as metadata.", backup),
      claim("Rebuild the write and search calls, issue new scoped credentials and reconnect source accounts on the destination. With a small sample, check the indexed result, source provenance, updated documents and isolation between namespaces before importing the rest.", superDocs + "/v5/api-reference/content-management"),
    ],
  },
  {
    slug: "claude-code-memory",
    name: "Claude Code memory",
    title: "Keep notes in Claude Code or share them across coding agents?",
    chooseUs: "Choose AgentMemory when another coding agent needs to retrieve a prior project decision, not just when Claude Code starts a new session.",
    chooseThem: "Choose built-in Claude Code auto memory if your work stays in Claude Code on one machine and you want editable project notes without running a separate service.",
    stay: "Switching probably isn’t worth it if a short CLAUDE.md and Claude’s existing notes already cover the handoffs you make. Keep instructions in CLAUDE.md either way.",
    workload: "One developer who already pays for Claude Pro monthly, one repo, 20 coding sessions with 20 notes and 20 lookups in a month, within the existing plan’s usage. Same Claude Code sessions on both sides; USD before tax.",
    agentmemoryCost: claim("$20 Claude Pro + $0 AgentMemory license + $0 additional memory-model charges for keyword recall on the existing machine = $20/month total, $0 incremental for memory. A second coding agent’s subscription is not included.", claudePricing),
    peer: {
      plan: "Claude Code local auto memory · 2.1.352 · Claude Pro monthly",
      release: claim("Claude Code 2.1.352 release notes", claudeDocs + "/changelog"),
      workflow: {
        setup: claim("Run claude from the test repo. Use /memory to check auto memory is on and find the memory folder. Ask Claude to save the note, then inspect the index and topic note. Start a fresh local session in the same repo and ask for the policy.", claudeMemory),
        prompt: `First session: Save this in auto memory: ${JOB_INPUT}
Fresh session: What is the Atlas exports retry policy? Quote the saved note.`,
        result: "Expected: the local memory folder contains a note for the policy and Claude can read it in a new session. Generated wording is not guaranteed; verify the file and the 30-second answer.",
      },
      decisions: {
        Integrations: claim("Built into Claude Code. CLAUDE.md is for instructions; auto memory is for Claude’s notes.", claudeMemory),
        Deployment: claim("This example is local Claude Code. Auto-memory files are machine-local and shared by worktrees of the same repo.", claudeMemory),
        "Usage limits": claim("Only the first 200 lines or 25 KB of MEMORY.md load at startup; other topic files are read on demand. Pro usage limits apply to the coding sessions.", claudeMemory),
        Permissions: claim("Auto memory lives under the user’s local Claude config by default; keep the directory protected by OS permissions. Workspace trust controls a repository-configured memory directory.", claudeMemory),
        "Data export": claim("Copy the local MEMORY.md index and Markdown topic files. Copy CLAUDE.md separately if it is not already in version control.", claudeMemory),
        Support: claim("Use Claude’s support for account issues or /feedback and GitHub issues for CLI problems.", claudeDocs + "/troubleshoot-install"),
      },
      cost: claim("1 Claude Pro monthly subscription × $20 + $0 separate auto-memory fee = $20/month total, $0 incremental for memory. No annual commitment assumed. If you exceed plan usage, check available upgrades and extra usage before enabling them.", claudePricing),
    },
    migration: [
      claim("Back up the Claude memory directory. Keep CLAUDE.md as instructions and save only useful facts to the matching AgentMemory project. The optional Claude bridge reads existing MEMORY.md and can create an export only when the target file is absent; it will not overwrite your notes.", bridge),
      claim("Reconnect the second agent’s MCP or hooks. Test a known decision in a fresh session in each agent and a different repo where it should not appear. Do not assume that Markdown notes become a record of past tool calls.", SITE_URL + "/agents"),
    ],
  },
];

export function getBuyingGuide(slug: string) {
  return BUYING_GUIDES.find((guide) => guide.slug === slug);
}

export function buyingGuidePath(slug: string) {
  return "/vs/" + slug;
}

export function buyingIndexMarkdown() {
  return [
    "# Compare AI memory tools", "",
    ...BUYING_GUIDES.map((guide) => `- [AgentMemory vs ${guide.name}](${SITE_URL}${buyingGuidePath(guide.slug)}): ${guide.title}`),
    "", `[All comparisons and archived benchmarks](${SITE_URL}/vs)`, "",
  ].join("\n");
}

export function buyingGuideMarkdown(guide: Guide) {
  const linked = ({ text, url }: Claim) => `[${text}](${url})`;
  const sides = [LOCAL_SIDE, guide.peer];
  return [
    `# AgentMemory vs ${guide.name}`, "", guide.title, "",
    "## Which should I choose?", "", guide.chooseUs, "", guide.chooseThem, "", guide.stay, "",
    "## Same job: save and find one decision", "", `Input: ${JOB_INPUT}`, "",
    ...sides.flatMap(({ plan, workflow }, i) => [
      `### ${plan} · ${i ? "Documented only" : "Tested firsthand"}`, "", linked(workflow.setup), "",
      "```", workflow.shell ?? workflow.prompt, "```", "", workflow.result, "",
    ]),
    "## Decision table", "",
    `| Topic | ${LOCAL_SIDE.plan} | ${guide.peer.plan} |`, "| --- | --- | --- |",
    ...DECISIONS.map((decision) => `| ${decision} | ${sides.map((side) => linked(side.decisions[decision])).join(" | ")} |`), "",
    "## Example monthly cost", "", guide.workload, "",
    `- AgentMemory: ${linked(guide.agentmemoryCost ?? LOCAL_SIDE.cost)}`,
    `- ${guide.name}: ${linked(guide.peer.cost)}`, "",
    "## What switching involves", "", ...guide.migration.map((item) => "- " + linked(item)), "",
    "## Who prepared this and how we checked it", "",
    `Prepared by the ${BUYING_GUIDES_AUTHOR}. Facts checked ${BUYING_GUIDES_CHECKED_ON}.`, "",
    BUYING_GUIDES_METHOD, "", ...sides.map((side) => "- " + linked(side.release)), "",
    BUYING_GUIDES_MAINTENANCE, "",
  ].join("\n");
}
