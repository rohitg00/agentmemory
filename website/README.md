# agentmemory website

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
public GitHub and npm statistics. Failed network requests retain the previous
statistics. Keep the full repository checkout available when building.

To check the production build locally:

```bash
npm run build
npm start
```

The `/docs` paths proxy to Mintlify through `vercel.json` in production. A plain
Next.js local preview does not apply those Vercel rewrites.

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

## Agent-facing responses

- `proxy.ts` negotiates on `Accept`: `text/markdown` gets Markdown for `/`, `/about`
  and `/contact`, and a Markdown 404 for unknown paths. `/api/*`, and unknown paths
  requested with `Accept: application/json`, get a JSON 404. Every answer from the
  proxy sends `Vary: Accept`. Known paths live in `lib/routes.ts`, which also feeds
  the sitemap.
- `public/openapi.json` describes the local REST API of a self-hosted agentmemory
  server. `npm run docs:sync` at the repository root regenerates it from the route
  registrations in `src/triggers` and `src/mcp` (`scripts/openapi.ts`), and
  `npm run docs:check` fails when it is stale. `/.well-known/api-catalog` links to it.
- The homepage JSON-LD is built in `lib/jsonld.ts`.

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

## Deploy

Import the repository into Vercel and set **Root Directory** to `website/`, or
run `npx vercel` from this directory. No environment variables are required.

## Third-party assets

The ChatGPT, Claude, Perplexity and Gemini marks in `components/site/AiLogos.tsx` come from [Lobe Icons](https://github.com/lobehub/lobe-icons) (`@lobehub/icons-static-svg` 1.107.0), MIT License, Copyright (c) 2023 LobeHub. The marks are trademarks of their owners and are used only to link to each assistant.
