# agentmemory website

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs.

The agentmemory website uses Next.js 16 App Router, React 19 and TypeScript.
It includes the homepage, benchmarks, security, privacy, changelog and comparison
pages, with light and dark themes.

## Local dev

```bash
cd website
npm install
npm run dev
# open http://localhost:3000
```

`npm run dev` and `npm run build` first run `scripts/gen-meta.mjs`. It reads
the repository's package version, source counts and changelog, and refreshes
public GitHub and npm statistics. Keep the full repository checkout available
when building, including `lib/generated-meta.json` for offline builds.

The site revalidates GitHub counts on requests every 15 minutes. Stars and
forks come from the repository API. Contributors use the total displayed
on GitHub's public repository sidebar. Its JSON format is undocumented, so
a failed request or a changed response shape leaves the saved total in place.
The optional `GITHUB_TOKEN` is sent only to the GitHub API. The build also
refreshes releases and npm downloads. The homepage rechecks downloads hourly.

To check the production build locally:

```bash
npm run build
npm start
```

In production, `/docs` paths proxy to Mintlify through `vercel.json`. On
`localhost` and `127.0.0.1`, the preview redirects those links to the same
path on the public documentation site.

## Content

- `app/` contains the page routes, metadata and shared theme styles.
- `components/site/` contains the homepage sections and CSS Modules.
- `lib/site.ts`, `lib/trust.ts`, `lib/trust-pages.ts` and `lib/rest.ts` hold shared product copy.
- `lib/llms.ts` generates the plain-text `llms.txt` and `llms-full.txt` pages.
- `app/security/page.tsx` describes the current runtime and authentication model.

The runtime uses iii Worker Compose with state, HTTP and agentmemory workers.
The REST API listens on port 3111 and the viewer on 3113 by default. Live viewer
updates use authenticated SSE through REST; there is no separate stream port or
bundled engine console. Keep website descriptions aligned with the runtime and
[upgrade guide](../docs/upgrades/iii-0.25.md). Historical changelog entries retain
the behavior of their release.

## Research articles

Start with a decision someone has to make. Follow a concrete case through the
system, including the failure that would make the obvious choice wrong. Link the
test or dataset and explain what a reader can reproduce. Keep a historical
measurement pinned to its build when the product changes.

Add a typed article in `lib/posts/` and register it in `POSTS` in
`lib/research.ts`. The summary, practical action, scope limit and numbered
source feed the “Copy for agent” preview and `/research.json`. Reference
numbers start at one. Select a relevant next article by slug. A new type of
content needs a text representation as well as its HTML rendering.

The index, category and author archives and each article accept
`Accept: text/markdown`. Append `.md` for clients without custom headers.
The [research index](app/research.json/route.ts) serves canonical URLs,
article summaries and a Markdown URL for each section at `/research.json`.
Each section includes its subsections, the study limit and relevant references.
Unknown or duplicate section IDs return 404. Try these requests on the local site.

```sh
curl -fsS http://localhost:3000/research.json
curl -fsS http://localhost:3000/research/retrying-agent-jobs.md
curl -fsS 'http://localhost:3000/research/retrying-agent-jobs.md?section=what-made-the-retry-safe'
curl -fsS -H 'Accept: text/markdown' http://localhost:3000/research
```

## Benchmark explorer

Open `/benchmarks` to compare local runs. The URL records the selected suite
and question group, for example `/benchmarks#atmbench/list`. The homepage,
explorer and JSON download use `public/benchmark-runs.json` for these eight suites.

The separate [HotpotQA study](../docs/benchmarks/2026-12-14-multi-hop-evidence.md)
at `/benchmarks#multi-hop` uses `public/multi-hop-evidence.json`. Keep the
primary sample separate from the overlapping comparison sample. The token
switch changes evidence coverage and the local and earlier reader results.
Astra and Fable appear only at 200 tokens. Keep prompt lengths, answer counts
and cost estimates together. Exclude all individual answers and usage logs.
Update the homepage, research article, agent-facing Markdown and site tests
together when replacing that snapshot.

When updating a run, keep its runner revision, metric, sample size and method
together. Record mean recall as a fraction and aggregate counts as integers.
Use `mode: "check"` for runs with simulated answers. The three examples in
`app/benchmarks/SearchExample.tsx` show the ranks of matching results for
specific ATM-Bench questions. Recheck those ranks against the run before
changing them. Keep individual result logs outside the public directory.

## Cross-tool comparisons

`/vs` uses `public/comparison-runs.json`. It reports source text coverage by question
type and how many hits overlap on the same questions. Its LoCoMo cohort requires
valid turn IDs. Three additional questions have valid sessions only, so the
session results in the benchmark explorer use a different denominator.

To rebuild the download, run `node scripts/compare-runs.mjs <run-directory>`.
Keep the original scoring files outside the website. The directory contains
`provider-live.json` with the AgentMemory revision and workload digest, plus
`locomo.json` and `hotpot.json` keyed by question ID. Each record has a `group`
and requires all seven keys `hybrid`, `lexical`, `mem`, `sm`, `h`, `langgraph` and
`fts`. Each method supplies binary scores at keys `400`, `1200` and `5` under
`raw` and `shared`. The latter uses a common BGE reranking step after retrieval.
Update the pinned inputs and the regression checks together when replacing a
run. Dated external results have their own sources in `app/vs/PublishedRun.tsx`.

## Agent-facing responses

- `proxy.ts` uses the `Accept` header to select a format. A `text/markdown`
  request gets Markdown for `/`, `/about`, `/benchmarks`, `/contact`,
  `/vs` and its three buying guides, research posts, `/agents` and each `/agents/<id>`, and
  a Markdown 404 for unknown paths. Unknown `/api/*` paths always get a JSON 404.
  Other unknown paths get one with `Accept: application/json`. Every answer from the
  proxy sends `Vary: Accept`. Known paths live in `lib/routes.ts`, which also feeds
  the sitemap.
- Each client has a static HTML guide, a matching `.md` URL for readers that
  cannot set request headers, and a setup record in `/agents.json`. Add clients
  to `lib/site.ts` or `lib/mcp-clients.ts`. The guide, sitemap, directory and
  both LLM indexes share this list. Include a host-specific configuration step
  and distinguish in-app commands from terminal commands.
- `public/openapi.json` describes the local REST API of a self-hosted agentmemory
  server. `npm run docs:sync` at the repository root regenerates it from the route
  registrations in `src/triggers` and `src/mcp` (`scripts/openapi.ts`), and
  `npm run docs:check` fails when it is stale. `/.well-known/api-catalog` links to it.
- `/api/openapi.json` describes the public setup API. Try `GET /api/agents`,
  then `GET /api/agents/codex`. The same guides are available through
  `list_agents` and `get_agent_setup` at `/mcp` over Streamable HTTP and
  on the homepage when the browser exposes the experimental WebMCP API.
  The [AI Catalog v0.9](https://ai-catalog.io/specification/)
  document at `/.well-known/ai-catalog.json` links to `/mcp/server-card`.
  These endpoints never connect to a memory server or execute setup commands.
- The homepage JSON-LD is built in `lib/jsonld.ts`.
- `lib/buying-guides.ts` is the research sheet for the featured `/vs` guides.
  Each side records the plan or version and source beside each claim. The
  shared date and method apply to that sheet only, not the historical
  benchmark and directory content. Review the relevant claims, commands and
  cost calculations before advancing the date.

## Tests

```bash
npm run build
npm test
```

`npm test` starts `next start` on a free port and checks the negotiation, 404s,
OpenAPI, API catalog, JSON-LD, canonical URLs and trust pages over HTTP. Set
`SITE_TEST_URL` to run the same checks against a deployment. `next start` replaces
the `Vary` header of prerendered pages, so the HTML `Vary: Accept` check only runs
against a deployment.

Run `SITE_TEST_BROWSER=chrome npm test` with Google Chrome installed to include
the benchmark navigation and WebMCP tests. The website workflow runs them on every build.
The browser test checks the default profile before simulating registration.
It reports when only the HTTP fallback is available. To check trial enrollment,
use the deployed `SITE_TEST_URL` and Chrome without experimental flags.

## Deploy

Import the repository into Vercel and set **Root Directory** to `website/`, or
run `npx vercel` from this directory. No environment variables are required.

The public guides, REST API, MCP and WebMCP require no signing key or login.
Leave `AGENTMEMORY_CATALOG_SIGNING_KEY` unset unless you need the optional
anonymous OAuth flow. It signs short-lived credentials so every instance can
verify a registration at `/api/session` without a session database. The only
scope is `session:read`. It grants no memory access.

To enable sessions, use 32 random bytes encoded as unpadded base64url.
Use a separate secret for each environment, shared by all instances in that
environment. Never reuse a personal or workspace credential. Redeploy after
setting or rotating the key. Rotation invalidates outstanding sessions.

Follow `/auth.md` on the deployment being tested. Production uses `www.agent-memory.dev`.
Vercel previews use the matching `VERCEL_URL` or `VERCEL_BRANCH_URL` for the
entire exchange. Stay on one host throughout. Without a key or a recognized
host, `/auth.md` describes public access only and OAuth routes return 404.

On versions of Chrome that require a [WebMCP origin trial](https://developer.chrome.com/docs/ai/webmcp),
set `WEBMCP_ORIGIN_TRIAL_TOKEN` to the public trial token issued by Chrome
for that exact origin. The site sends it in the `Origin-Trial` header on HTML
pages. Leave it unset without an active trial. Clients can always use the
Streamable HTTP endpoint or public REST guides directly.

Two optional variables connect the site to Google. Set them for the Production
environment only, so previews and forks send no data.

- `NEXT_PUBLIC_GOOGLE_TAG_ID` is the ID in the snippet that Google Analytics
  shows under "Install manually": a container ID such as `GTM-XXXXXXXX`, or a
  Google tag or measurement ID such as `GT-XXXXXXX` or `G-XXXXXXXXXX`. When it
  is set, every page loads the matching Google snippet and the privacy page
  gains a section about the website. Any other value fails the build. On
  Vercel the tag loads in the production environment only. A `GTM-` container
  runs whatever tags are published in it, so limit who can publish there.
- `GOOGLE_SITE_VERIFICATION` is the `content` value of the HTML tag that Google
  Search Console offers for a URL-prefix property. The production site does not
  need it: `public/google014dc95dc5ad9865.html` verifies `www.agent-memory.dev`
  by the HTML file method. Keep that file, and its entry in `lib/routes.ts`, or
  Search Console loses the verification. A fork that deploys its own site
  should delete both.

Both are read at build time, so redeploy after changing them. Submit
`/sitemap.xml` in Search Console. The `/docs` pages are served by Mintlify and
take their own analytics settings in Mintlify.

## Third-party assets

The ChatGPT, Claude, Perplexity and Gemini marks in `components/site/AiLogos.tsx` come from [Lobe Icons](https://github.com/lobehub/lobe-icons) (`@lobehub/icons-static-svg` 1.107.0), MIT License, Copyright (c) 2023 LobeHub. The marks are trademarks of their owners and are used only to link to each assistant.
