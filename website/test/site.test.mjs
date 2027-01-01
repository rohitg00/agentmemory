import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const websiteDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(websiteDir, "..");
const SITE = "https://www.agent-memory.dev";
const remote = process.env.SITE_TEST_URL?.replace(/\/$/, "");
let base = remote;
let server;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(url) {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`server did not start at ${url}`);
}

async function startServer() {
  assert.ok(existsSync(join(websiteDir, ".next", "BUILD_ID")), "run `npm run build` before `npm test`");
  const port = await freePort();
  server = spawn(process.execPath, [join(websiteDir, "node_modules", "next", "dist", "bin", "next"), "start", "-p", String(port)], {
    cwd: websiteDir,
    stdio: "ignore",
  });
  base = `http://127.0.0.1:${port}`;
  await waitFor(`${base}/llms.txt`);
}

let catalog;
before(async () => {
  if (!remote) await startServer();
  const response = await fetch(`${base}/agents.json`);
  assert.equal(response.status, 200);
  catalog = await response.json();
});

after(() => {
  server?.kill();
});

const get = (path, init = {}) => fetch(`${base}${path}`, { redirect: "manual", ...init });
const accept = (path, value, init = {}) => get(path, { ...init, headers: { accept: value, ...init.headers } });
const varyIncludesAccept = (res) => (res.headers.get("vary") ?? "").split(",").some((v) => v.trim().toLowerCase() === "accept");
const text = (html) => html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

function jsonLd(html) {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
}

function metaContent(html, attr, name) {
  const match = html.match(new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`));
  return match?.[1].replace(/&amp;/g, "&");
}

function pngSize(bytes) {
  const view = Buffer.from(bytes);
  assert.equal(view.subarray(1, 4).toString("latin1"), "PNG");
  return { width: view.readUInt32BE(16), height: view.readUInt32BE(20) };
}

async function assertCard(path) {
  const res = await get(path);
  assert.equal(res.status, 200, path);
  assert.equal(res.headers.get("content-type"), "image/png", path);
  assert.deepEqual(pngSize(await res.arrayBuffer()), { width: 1200, height: 630 }, path);
  return res;
}

function comparisonSlugs() {
  const source = readFileSync(join(websiteDir, "lib", "compare.ts"), "utf8");
  return [...source.matchAll(/^ {4}slug: "([^"]+)"/gm)].map((m) => m[1]);
}

function researchPosts() {
  const dir = join(websiteDir, "lib", "posts");
  return readdirSync(dir).map((name) => {
    const source = readFileSync(join(dir, name), "utf8");
    const field = (key) => source.match(new RegExp(`^  ${key}: "([^"]+)"`, "m"))?.[1];
    const canonical = source.match(/^  canonicalUrl: ([A-Z_]+|"[^"]+"),/m)?.[1];
    const constant = canonical && !canonical.startsWith('"') ? source.match(new RegExp(`const ${canonical} = "([^"]+)"`))?.[1] : canonical?.slice(1, -1);
    const categories = [...(source.match(/^  categories: \[([^\]]*)\]/m)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    return { slug: field("slug"), title: field("title"), date: field("date"), categories, author: field("author"), canonical: constant };
  });
}

const externalCanonical = (path) => researchPosts().find((p) => `/research/${p.slug}` === path)?.canonical;

function operationPairs(spec) {
  return Object.entries(spec.paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`)).sort();
}

function pageRoutes() {
  const app = join(websiteDir, "app");
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name === "page.tsx") {
        const route = relative(app, dirname(path)).split(sep).join("/");
        if (route === "vs/[slug]") out.push(...comparisonSlugs().map((slug) => `/vs/${slug}`));
        else if (route === "agents/[slug]") out.push(...catalog.agents.map((a) => "/agents/" + a.id));
        else if (route === "research/[slug]") out.push(...researchPosts().map((p) => `/research/${p.slug}`));
        else if (route === "research/category/[cat]") out.push(...[...new Set(researchPosts().flatMap((p) => p.categories))].map((c) => `/research/category/${c}`));
        else if (route === "research/author/[slug]") out.push(...[...new Set(researchPosts().map((p) => p.author))].map((a) => `/research/author/${a}`));
        else out.push(route ? `/${route}` : "/");
      }
    }
  };
  walk(app);
  return out.sort();
}

if (!remote) {
  test("local previews open the hosted docs at the same path", async () => {
    for (const path of ["/docs", "/docs/deployment"]) {
      const response = await get(path);
      assert.equal(response.status, 307);
      assert.equal(response.headers.get("location"), SITE + path);
    }
  });
}

// Pages keep npm's answer for an hour, so check that npm has the version, not that it is the newest.
async function assertOnNpm(version) {
  assert.match(version ?? "", /^\d+\.\d+\.\d+$/);
  let status;
  for (let attempt = 0; attempt < 3 && status !== 200 && status !== 404; attempt++) {
    await sleep(attempt * 2000);
    const release = await fetch(`https://registry.npmjs.org/@agentmemory/agentmemory/${version}`, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    status = release?.status;
  }
  assert.equal(status, 200, status === 404 ? `npm does not serve ${version}` : `npm did not answer for ${version}`);
}

test("every page names a version that npm serves", async () => {
  const [home, changelog, llms, full] = await Promise.all(["/", "/changelog", "/llms.txt", "/llms-full.txt"].map((path) => get(path).then((r) => r.text())));
  const app = jsonLd(home).flatMap((item) => item["@graph"] ?? item).find((item) => item.softwareVersion);
  const named = [
    app?.softwareVersion,
    llms.match(/Current version: ([\d.]+)\. /)?.[1],
    full.match(/^Version ([\d.]+)\. /m)?.[1],
    ...[home, changelog].map((html) => text(html).match(/Changelog · v\s*([\d.]+)/)?.[1]),
  ];
  for (const version of new Set(named)) await assertOnNpm(version);
  if (remote) return; // Live pages refresh on their own timers, and a deployment has its own changelog.
  assert.equal(new Set(named).size, 1, named.join(", "));
  const noted = JSON.parse(readFileSync(join(websiteDir, "lib", "generated-changelog.json"), "utf8")).map((release) => release.version);
  assert.equal(changelog.match(/<h2><a href="#v([\d.]+)"/)?.[1], noted.includes(named[0]) ? named[0] : noted[0]);
});

describe("markdown content negotiation", () => {
  test("/ returns Markdown to Accept: text/markdown", async () => {
    const res = await accept("/", "text/markdown");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^text\/markdown; charset=utf-8/);
    assert.ok(varyIncludesAccept(res));
    const body = await res.text();
    assert.match(body, /^# agentmemory: persistent memory for AI coding agents\n/);
    await assertOnNpm(body.match(/^Version ([\d.]+)\. /m)?.[1]);
    assert.equal(res.headers.get("cache-control"), "public, max-age=0, must-revalidate"); // It names the version on npm.
    assert.ok(body.includes("npx -y @agentmemory/agentmemory@latest"));
    assert.ok(!body.includes("<html"));
  });

  test("/ Markdown covers the questions shown on the HTML page", async () => {
    const [html, markdown] = await Promise.all([
      accept("/", "text/html").then((r) => r.text()),
      accept("/", "text/markdown").then((r) => r.text()),
    ]);
    const faq = html.match(/<section id="faq"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.doesNotMatch(faq, /<details[^>]* open/);
    const questions = [...faq.matchAll(/<summary><span>([^<]+)<\/span>/g)].map((m) => m[1].replace(/&#x27;/g, "'"));
    const structured = jsonLd(html).find((item) => item["@type"] === "FAQPage");
    assert.deepEqual(questions, structured.mainEntity.map((item) => item.name));
    assert.ok(questions.length >= 3);
    for (const q of questions) assert.ok(markdown.includes(`### ${q}`), `markdown is missing FAQ "${q}"`);
  });

  test("renders project counts before client-side scripts run", async () => {
    const home = text(await accept("/", "text/html").then((res) => res.text()));
    assert.match(home, /\b[1-9][\d,]* GitHub stars\b/);
    assert.match(home, /\b[1-9][\d,.]*[KMB]? Total npm downloads\b/i);
  });

  test("/ still returns HTML to browsers and to Accept: text/html", async () => {
    for (const value of ["text/html", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "*/*"]) {
      const res = await accept("/", value);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /^text\/html/);
      assert.match(await res.text(), /<h1/);
    }
  });

  test("/ as Markdown is not prerendered, because Vercel replaces Vary on prerendered routes", { skip: remote ? "needs a local build" : false }, () => {
    const { routes } = JSON.parse(readFileSync(join(websiteDir, ".next", "prerender-manifest.json"), "utf8"));
    assert.ok("/llms.txt" in routes);
    assert.ok(!("/index.md" in routes));
  });

  test("/ HTML response varies on Accept", { skip: remote ? false : "next start rewrites Vary on prerendered pages; run with SITE_TEST_URL against a Vercel deployment" }, async () => {
    const res = await accept("/", "text/html");
    assert.ok(varyIncludesAccept(res), `vary: ${res.headers.get("vary")}`);
  });

  test("/ advertises the API catalog and llms.txt in a Link header", async () => {
    const res = await accept("/", "text/markdown");
    const link = res.headers.get("link");
    assert.match(link, /<\/\.well-known\/api-catalog>; rel="api-catalog"/);
    assert.match(link, /<\/llms\.txt>; rel="describedby"; type="text\/plain"/);
  });

  test("about and contact pages have Markdown versions", async () => {
    for (const path of ["/about", "/contact"]) {
      const res = await accept(path, "text/markdown");
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /^text\/markdown/);
      const markdown = await res.text();
      assert.match(markdown, /^# /);
      assert.match(markdown, /agent-memory\.dev is the only official AgentMemory website/);
      assert.match(markdown, /no account on X\./);
      assert.doesNotMatch(markdown, /linkedin/i);
    }
  });

  test("Markdown wins only when the client prefers it", async () => {
    const cases = [
      ["text/markdown, text/html;q=0.9", /^text\/markdown/],
      ["text/html, text/markdown", /^text\/html/],
      ["text/html;q=0.5, text/markdown", /^text\/markdown/],
      ["text/*", /^text\/html/],
      ["application/json, text/markdown;q=0.5", /^text\/markdown/],
      ["application/json", /^text\/html/],
    ];
    for (const [value, type] of cases) {
      const res = await accept("/", value);
      assert.match(res.headers.get("content-type"), type, value);
    }
  });
});

describe("tool comparisons", () => {
  const comparison = JSON.parse(readFileSync(join(websiteDir, "public", "comparison-runs.json"), "utf8"));
  const { locomo, hotpot } = comparison.datasets;
  const peers = ["mem0", "supermemory", "hindsight", "langgraph"];
  const published = ["tenure", "yourmemory", "atomicmemory", "supermemory", "gbrain", "hindsight", "cognee", "mem0", "zep", "a-mem"];

  test("cross-tool coverage is available as aggregate JSON with consistent paired counts", async () => {
    const res = await accept("/comparison-runs.json", "application/json");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), comparison);
    assert.match(comparison.revision, /^[a-f0-9]{40}$/);
    for (const dataset of [locomo, hotpot]) {
      const [all, ...groups] = dataset.views;
      assert.match(dataset.scoresSha256, /^[a-f0-9]{64}$/);
      assert.equal(groups.reduce((sum, view) => sum + view.n, 0), all.n);
      for (const order of ["original", "reranked"]) {
        for (const limit of ["short", "long", "five"]) {
          for (const view of dataset.views) {
            const scores = view[order][limit];
            assert.deepEqual(Object.keys(scores).sort(), Object.keys(comparison.systems).sort());
            for (const [key, { hits }] of Object.entries(scores)) {
              assert.ok(Number.isInteger(hits) && hits >= 0 && hits <= view.n);
              if (view === all) {
                assert.equal(hits, groups.reduce((n, group) => n + group[order][limit][key].hits, 0));
              }
              if (limit === "short") assert.ok(hits <= view[order].long[key].hits);
              if (key === "hybrid" || key === "lexical") continue;
              for (const rank of ["hybrid", "lexical"]) {
                const both = scores[key][rank];
                assert.ok(Number.isInteger(both) && both >= 0 && both <= Math.min(hits, scores[rank].hits));
                assert.ok(hits + scores[rank].hits - both <= view.n);
                if (view === all) assert.equal(both, groups.reduce((n, group) => n + group[order][limit][key][rank], 0));
              }
            }
          }
        }
      }
    }
  });

  test("the benchmark headline matches all six original-order results", async () => {
    const path = "/retrieval-0.9.37.json";
    const report = await accept(path, "application/json").then(r => r.json());
    assert.equal(report.peerDate, comparison.date);
    assert.equal(report.peerRevision, comparison.revision);
    assert.deepEqual(report.datasets.map(d => d.name), [hotpot.name, locomo.name]);
    const [home, vs, page, md, full, index] = await Promise.all([
      accept("/", "text/html"), accept("/vs", "text/html"), accept("/benchmarks", "text/html"),
      accept("/benchmarks", "text/markdown"), get("/llms-full.txt"), get("/llms.txt"),
    ].map(async res => (await res).text()));
    const teaser = home.match(/<section id="benchmarks"[\s\S]*?<\/section>/)?.[0] ?? "";
    const board = html => text(html.match(/<section id="retrieval"[\s\S]*?<\/section>/)?.[0] ?? "");
    assert.ok(home.includes('href="/benchmarks#retrieval"'));
    assert.match(text(teaser), /First on HotpotQA and LoCoMo in local tests/);
    assert.match(text(teaser), /30 more HotpotQA questions and 64 more LoCoMo questions/);
    assert.match(text(page), /LoCoMo is the only one with a cross-tool comparison/);
    assert.match(text(teaser), /archived local runs/);
    for (const doc of [md, full, index]) {
      assert.ok(doc.includes(SITE + path));
      assert.match(doc, /six local comparisons on HotpotQA and LoCoMo/);
      assert.match(doc, /three cutoffs on each of two datasets/);
      assert.match(doc, /archived runs/);
    }
    assert.equal(jsonLd(page).find(entry => entry["@type"] === "Dataset").distribution.contentUrl, SITE + path);
    const keys = { Mem0: "mem0", "Supermemory Local": "supermemory", LangGraph: "langgraph", Hindsight: "hindsight", "SQLite FTS5": "sqlite" };
    for (const [i, { n, rows }] of report.datasets.entries()) {
      const all = [hotpot, locomo][i].views.find(v => v.id === "all");
      assert.equal(n, all.n);
      assert.deepEqual(rows.map(row => row.tool), ["AgentMemory", ...Object.keys(keys), "AgentMemory 0.9.36"]);
      for (const row of rows) {
        for (const cutoff of ["five", "short", "long"]) {
          const hits = row[cutoff];
          assert.ok(Number.isInteger(hits) && hits >= 0 && hits <= n);
          if (row !== rows[0]) assert.ok(hits < rows[0][cutoff], row.tool);
          assert.equal(row.archived, row.tool in keys);
          if (row.archived) assert.equal(hits, all.original[cutoff][keys[row.tool]].hits);
          const value = Number((100 * hits / n).toFixed(2)) + "%";
          for (const doc of [board(vs), board(page), md, full]) assert.ok(doc.includes(value), row.tool + " " + cutoff);
          if (cutoff === "short") assert.ok(text(teaser).includes(value));
        }
      }
    }
  });

  test("the homepage and research note explain the same six margins as the report", async () => {
    const path = "/research/retrieval-budgets";
    const [report, home, page, article] = await Promise.all([
      get("/retrieval-0.9.37.json").then(r => r.json()),
      get("/").then(r => r.text()),
      get("/benchmarks").then(r => r.text()),
      accept(path, "text/markdown").then(r => r.text()),
    ]);
    const table = home.match(/<section id="benchmarks"[\s\S]*?<\/section>/)?.[0] ?? "";
    const controls = [...table.matchAll(/aria-pressed="(true|false)" aria-controls="coverage-table"[^>]*>([^<]+)/g)];
    assert.deepEqual(controls.map(m => [m[2], m[1]]), [
      ["Top 5", "false"], ["400 tokens", "true"], ["1,200 tokens", "false"],
    ]);
    assert.ok(home.indexOf('id="benchmarks"') < home.indexOf('id="how"'));
    for (const html of [home, page]) assert.ok(html.includes('href="' + path + '"'));
    assert.ok(page.includes('aria-controls="retrieval-tables"'));
    assert.match(text(page), /Show counts/);
    const targets = [...page.matchAll(/<a href="#([^"]+)"/g)].map(m => m[1]);
    for (const id of ["retrieval", "multi-hop", "suites", "methods"]) {
      assert.ok(targets.includes(id) && page.includes('id="' + id + '"'), id);
    }
    let wins = 0;
    for (const { name, rows, n } of report.datasets) {
      for (const [key, label] of Object.entries(report.limits)) {
        const hits = rows.find(row => row.tool === "AgentMemory")[key];
        const peer = Math.max(...rows.filter(row => row.archived).map(row => row[key]));
        if (hits > peer) wins++;
        assert.ok(article.includes(`| ${name} | ${label} | ${hits} / ${n} | ${peer} / ${n} | +${hits - peer} |`));
      }
    }
    assert.ok(text(page).includes(`First in ${wins} of 6 local retrieval tests`));
    assert.match(text(table), /6\s*\/\s*6 first-place finishes across 1,731 questions/);
  });

  test("score grids and tool matchups start with the same recorded local results", async () => {
    const report = await get("/retrieval-0.9.37.json").then(r => r.json());
    const benchmark = await get("/benchmarks").then(r => r.text());
    const compare = await get("/vs").then(r => r.text());
    const start = benchmark.indexOf('id="score-grids"');
    assert.ok(start >= 0 && start < benchmark.indexOf('id="score-comparison"'), "local retrieval leads the comparisons");
    assert.match(benchmark, /<input\b(?=[^>]*aria-controls="score-grids")(?=[^>]*type="checkbox")(?=[^>]*checked="")/);
    const controls = [...benchmark.matchAll(/<button\b([^>]*aria-controls="score-grids"[^>]*)>([\s\S]*?)<\/button>/g)];
    assert.deepEqual(controls.map(([, attrs, label]) => [text(label).trim(), attrs.includes('aria-pressed="true"')]), [
      ["Top 5", false], ["400 tokens", true], ["1,200 tokens", false],
    ]);
    const grids = benchmark.slice(start, benchmark.indexOf("</section>", start)).replaceAll("<!-- -->", "");
    const figures = grids.match(/<figure\b[\s\S]*?<\/figure>/g) ?? [];
    assert.equal(figures.length, report.datasets.length);
    const match = text(compare.split('id="match-scores"')[1]?.split("</section>")[0] ?? "");
    const choices = [...compare.matchAll(/aria-pressed="(true|false)" aria-controls="match-scores"[^>]*>([^<]+)/g)]
      .map(([, pressed, label]) => [label, pressed]);
    const archived = report.datasets[0].rows.filter(row => row.archived);
    const margin = report.datasets.reduce((sum, { rows }) => sum + rows[0].short -
      Math.max(...rows.filter(row => row.archived).map(row => row.short)), 0);
    assert.ok(text(benchmark).includes(margin + " more questions"));
    assert.match(text(compare), /AgentMemory led in 6 of 6/);
    assert.deepEqual(choices.slice(0, archived.length), archived.map(({ tool }, i) => [tool, String(i === 0)]));
    for (const [i, { name, n, rows }] of report.datasets.entries()) {
      const figure = figures[i];
      const caption = figure.match(/<figcaption\b[\s\S]*?<\/figcaption>/)?.[0] ?? "";
      assert.ok(text(caption).includes(name), name);
      const lists = figure.match(/<ol\b[\s\S]*?<\/ol>/g) ?? [];
      assert.equal(lists.length, 1, name);
      const items = [...lists[0].matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/g)];
      const ranked = rows.filter(row => row.tool === "AgentMemory" || row.archived).sort((a, b) => b.short - a.short);
      assert.equal(items.length, ranked.length, name);
      for (const [rank, { tool, short }] of ranked.entries()) {
        const [, attrs, body] = items[rank];
        const place = 1 + ranked.filter(row => row.short > short).length;
        assert.equal(text(body).trim(), `#${place} ${tool} ${Number((100 * short / n).toFixed(2))}%`, name);
        assert.equal(attrs.includes('data-own="true"'), tool === "AgentMemory", tool);
      }
      const candidate = rows.find(row => row.tool === "AgentMemory");
      const peer = rows.find(row => row.tool === archived[0].tool);
      const best = Math.max(...rows.filter(row => row.archived).map(row => row.short));
      assert.ok(text(figure).includes(candidate.short.toLocaleString("en-US") + " of " + n.toLocaleString("en-US") + " questions"));
      assert.ok(text(figure).includes("+" + (candidate.short - best) + " questions"));
      for (const key of Object.keys(report.limits)) {
        for (const tool of [candidate, peer]) assert.ok(match.includes(Number((tool[key] * 100 / n).toFixed(2)) + "%"));
      }
    }
  });

  test("the earlier comparison stays available, including cases where fewer results reverse the order", async () => {
    const [all] = locomo.views;
    const { short, long, five } = all.original;
    assert.equal(all.n, 1531);
    assert.equal(hotpot.views[0].n, 200);
    assert.equal(long.langgraph.hits, 1055);
    assert.equal(hotpot.views[0].original.long.langgraph.hits, 188);
    assert.equal(long.hybrid.hits - long.mem0.hits, 30);
    assert.equal(short.hybrid.hits - short.mem0.hits, 3);
    assert.equal(short.hybrid.hits - short.mem0.hybrid, 143);
    assert.equal(short.mem0.hits - short.mem0.hybrid, 140);
    assert.equal(five.hybrid.hits - five.mem0.hits, -52);
    const html = await accept("/vs", "text/html").then((r) => r.text());
    const chart = text(html.slice(html.indexOf("Local retrieval benchmarks"), html.indexOf("PrecisionMemBench")));
    for (const key of ["hybrid", ...peers, "sqlite"]) {
      assert.ok(chart.includes((long[key].hits / all.n * 100).toFixed(2) + "%"), key);
    }
    assert.match(chart, /Featured run/);
    assert.match(chart, /140.*110/);
    assert.ok(html.includes('href="/vs/mem0#locomo/all/long/hybrid/original/mem0"'));
    assert.match(html, /href="\/comparison-runs.json"/);
    assert.ok(html.indexOf("Evidence coverage") < html.indexOf("Compare features"));
    for (const type of ["text/html", "text/markdown"]) {
      const page = await accept("/benchmarks", type).then((r) => r.text());
      assert.ok(page.includes("/vs"));
    }
  });

  test("the Markdown comparison index includes the full directory and archived retrieval evidence", async () => {
    const res = await accept("/vs", "text/markdown");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^text\/markdown/);
    const markdown = await res.text();
    const [featuredAndEvidence, directory] = markdown.split("## Full comparison directory");
    assert.match(featuredAndEvidence, /## Buying guides/);
    assert.match(featuredAndEvidence, /archived runs/);
    assert.ok(featuredAndEvidence.includes(SITE + "/comparison-runs.json"));
    assert.ok(!markdown.includes(`](${SITE}/vs)`));
    for (const slug of comparisonSlugs()) {
      assert.ok(directory.includes(`](${SITE}/vs/${slug})`), slug);
    }
  });

  test("featured buying guides give a sourced recommendation before the comparison evidence", async () => {
    const slugs = ["mem0", "supermemory", "claude-code-memory"];
    const directory = await accept("/vs", "text/html").then((response) => response.text());
    const featured = directory.match(/<section[^>]+id="buying-guides"[\s\S]*?<\/section>/)?.[0] ?? "";
    const full = await get("/llms-full.txt").then((response) => response.text());
    for (const slug of slugs) {
      const path = `/vs/${slug}`;
      assert.ok(featured.includes(`href="${path}"`), slug);
      assert.ok(full.includes(SITE + path), slug);
      const res = await accept(path, "text/html");
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes(`rel="canonical" href="${SITE}${path}"`));
      assert.ok(html.indexOf('id="verdict"') < html.indexOf('id="feature-comparison"'));
      for (const id of ["verdict", "same-job", "decision-table", "monthly-cost", "switching", "comparison-method"]) {
        assert.ok(html.includes(`id="${id}"`), id);
      }
      const rows = html.match(/<section id="decision-table"[\s\S]*?<\/section>/)?.[0] ?? "";
      assert.equal((rows.match(/Source for /g) || []).length, 12);
      const md = await accept(path, "text/markdown");
      assert.equal(md.status, 200);
      assert.match(md.headers.get("content-type"), /^text\/markdown/);
      const markdown = await md.text();
      assert.match(markdown, /Which should I choose\?/);
      assert.match(markdown, /Tested firsthand[\s\S]+Documented only/);
      assert.ok(markdown.includes('export AGENTMEMORY_SECRET="$(cat "$HOME/.agentmemory/secret")"'));
      assert.match(markdown, /Facts checked 2026-12-18/);
    }
  });

  test("every listed tool has a side-by-side guide with sources in the initial HTML", async () => {
    const slugs = comparisonSlugs();
    assert.equal(new Set(slugs).size, slugs.length);
    for (const slug of [...peers, ...published]) assert.ok(slugs.includes(slug), slug);
    const directory = await accept("/vs", "text/html").then((r) => r.text());
    const main = directory.slice(directory.indexOf("<main"), directory.indexOf("</main>"));
    assert.equal(main.match(/href="#retrieval"/g)?.length, 1, "only the scores link targets the results");
    assert.match(main, /href="#feature-retrieval"[^>]*>Retrieval<\/a>/);
    assert.match(main, /aria-label="Search comparisons"/);
    assert.match(text(main), new RegExp("browse all " + slugs.length + " comparisons"));
    assert.match(text(main), /With scores.*Memory services.*Developer tools.*Frameworks.*Platforms/);
    const llms = await get("/llms.txt").then((r) => r.text());
    for (const slug of slugs) {
      assert.ok(main.includes(`href="/vs/${slug}"`));
      assert.ok(llms.includes(`${SITE}/vs/${slug}`), slug);
      const res = await accept(`/vs/${slug}`, "text/html");
      assert.equal(res.status, 200);
      const html = await res.text();
      const table = html.match(/<table\b[^>]*id="feature-comparison"[\s\S]*?<\/table>/)?.[0] ?? "";
      const measured = html.match(/<section id="retrieval"[\s\S]*?<\/section>/)?.[0];
      assert.equal(Boolean(measured), peers.includes(slug), slug);
      if (measured) {
        const names = [...measured.matchAll(/<th scope="row">([^<]+)<\/th>/g)].map(m => m[1]);
        const peer = { mem0: "Mem0", supermemory: "Supermemory Local", hindsight: "Hindsight", langgraph: "LangGraph" }[slug];
        assert.deepEqual(names, ["AgentMemory", peer, "AgentMemory", peer]);
      }
      assert.match(text(table), /When to choose/);
      assert.match(table, /<table[^>]*role="table"/);
      assert.equal((table.match(/role="row"/g) || []).length, 9);
      assert.equal((table.match(/role="columnheader"/g) || []).length, 3);
      assert.equal((table.match(/<th scope="row" role="rowheader"/g) || []).length, 8);
      assert.equal((table.match(/role="cell"/g) || []).length, 16);
      if (slug === "zep") assert.ok(table.includes('href="https://help.getzep.com/install-sdks"'));
      assert.equal((table.match(/Source for /g) || []).length, 12);
      assert.ok(html.includes('href="/benchmarks"'));
      assert.equal(html.includes('aria-label="Local retrieval benchmarks"'), peers.includes(slug), slug);
      if (!peers.includes(slug)) assert.match(text(html), /on our local test sets/);
      assert.equal(html.includes("PrecisionMemBench"), published.includes(slug), slug);
      assert.doesNotMatch(text(html), /haven’t run the other products/);
    }
  });
});

describe("benchmark explorer", () => {
  const runs = JSON.parse(readFileSync(join(websiteDir, "public", "benchmark-runs.json"), "utf8"));

  test("download retains raw fractions, counts and pinned runner revisions", async () => {
    const res = await accept("/benchmark-runs.json", "application/json");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^application\/json/);
    assert.deepEqual(await res.json(), runs);
    const modes = {
      atmbench: "mean", longmemeval: "count", locomo: "count", dolphinbench: "count", personamem: "count",
      beam: "check", memoryagentbench: "mean", enterpriseragbench: "mean",
    };
    assert.deepEqual(runs.suites.map((s) => s.id).sort(), Object.keys(modes).sort());
    for (const { id, mode, rows, views } of runs.suites) {
      assert.equal(mode, modes[id], id);
      assert.ok(rows.length && views.length, id);
      for (const row of rows) assert.match(row.revision, /^[a-f0-9]{40}$/, id);
      for (const { n, unit, values, metric } of views) {
        assert.ok(Number.isInteger(n) && n > 0 && unit, id);
        assert.equal(values.length, rows.length, id);
        for (const value of values) {
          assert.ok(Number.isFinite(value) && value >= 0, id);
          assert.ok(mode === "mean" ? value <= 1 : Number.isInteger(value) && value <= n, id);
        }
        if (mode === "check") {
          assert.equal(metric, "Prepared", id);
          assert.equal(values.reduce((a, b) => a + b, 0), n, id);
        }
      }
    }
  });

  const browserOnly = {
    skip: process.env.SITE_TEST_BROWSER ? false : "set SITE_TEST_BROWSER=chrome to run with installed Chrome",
  };

  async function openBenchmarks(t) {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ channel: process.env.SITE_TEST_BROWSER });
    t.after(() => browser.close());
    const page = await browser.newPage({ reducedMotion: "reduce" });
    await page.goto(base + "/benchmarks");
    return page;
  }

  test("LongMemEval-V2 switches metrics and units on narrow screens", browserOnly, async t => {
    const page = await openBenchmarks(t);
    await page.setViewportSize({ width: 360, height: 800 });
    const { trajectoryEvidence: data } = await (await get("/benchmark-runs.json")).json();
    const chart = page.locator("#longmemeval-v2");
    const controls = chart.getByRole("group", { name: "LongMemEval-V2 metric" });
    for (const [name, key, label] of [
      ["Latency", "searchP95Ms", n => n.toFixed(2) + " ms"],
      ["CPU", "totalCpuMs", n => n.toFixed(2) + " ms"],
      ["Setup", "setupCpuMs", n => (n / 1000).toFixed(2) + " s"],
      ["Memory", "peakRssMiB", n => Math.round(n).toLocaleString("en-US") + " MiB"],
      ["Evidence", "complete", n => n + " / " + data.eligible],
    ]) {
      await controls.getByRole("button", { name, exact: true }).press("Enter");
      await controls.getByRole("button", { name, pressed: true }).waitFor();
      const expected = data.tiers.flatMap(tier => [label(tier.raw[key]), label(tier.changes[key])]);
      assert.deepEqual(await chart.locator("figure b").allTextContents(), expected);
      assert.ok(await chart.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    await page.locator("#reader-evidence summary").click();
    assert.ok(await page.locator("#reader-evidence details").evaluate(el => el.open));
  });

  test("the all-benchmarks shortcut returns to the comparison after opening a score", browserOnly, async t => {
    const page = await openBenchmarks(t);
    const chart = page.getByRole("region", { name: "Benchmark comparisons" });
    const all = chart.getByRole("button", { name: "All benchmarks", pressed: true });
    const shortcut = page.getByRole("link", { name: "All benchmarks", exact: true });
    for (const width of [1440, 1130, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await shortcut.click();
      await all.waitFor();
      const picker = chart.getByRole("combobox", { name: "Published benchmark" });
      if (width === 1440) {
        const tabs = chart.getByRole("group", { name: "Published benchmark" });
        const tops = await tabs.getByRole("button").evaluateAll(items => items.map(item => item.offsetTop));
        assert.equal(new Set(tops).size, 1);
      } else {
        await picker.waitFor();
      }
      const measured = chart.getByRole("region", { name: "Measured scores" });
      await measured.getByRole("button", { name: "Compare LoCoMo", exact: true }).click();
      await chart.getByRole("button", { name: "Scores", pressed: true }).waitFor();
      assert.ok(!page.url().endsWith("#all-benchmarks"));
      await shortcut.press("Enter");
      await all.waitFor();
      await measured.waitFor();
      assert.ok(await chart.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
  });

  test("the LongMemEval-S shortcut reopens the answer chart after changing benchmarks or views", browserOnly, async t => {
    const page = await openBenchmarks(t);
    const shortcut = page.getByRole("link", { name: /LongMemEval-S.*accuracy/ });
    const chart = page.getByRole("region", { name: "Benchmark comparisons" });
    const button = (name, pressed) => chart.getByRole("button", { name, exact: true, pressed });
    const score = (await shortcut.innerText()).match(/[\d.]+%/)?.[0];
    assert.ok(score);
    const answer = chart.getByRole("link", { name: "AgentMemory " + score, exact: true });
    for (const choice of ["LoCoMo", "All benchmarks", "Score vs. context"]) {
      await button(choice).click();
      await button(choice, true).waitFor();
      await shortcut.click();
      await button("Scores", true).waitFor();
      await button("LongMemEval-S", true).waitFor();
      await answer.waitFor();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const picker = chart.getByRole("combobox", { name: "Published benchmark" });
    const peers = chart.getByRole("switch", { name: "Show competitors" });
    await peers.uncheck();
    await picker.selectOption("LoCoMo");
    await answer.waitFor({ state: "hidden" });
    await shortcut.press("Enter");
    await answer.waitFor();
    assert.equal(await picker.inputValue(), "LongMemEval-S");
    assert.equal(await peers.isChecked(), false);
  });

  test("graded answers open the matching comparison and retain the competitor setting", browserOnly, async t => {
    const page = await openBenchmarks(t);
    const chart = page.locator("#score-comparison");
    const highlights = page.getByRole("region", { name: "Graded answers" });
    const grades = await (await get("/benchmark-grades.json")).json();
    const answers = await (await get("/longmemeval-answers.json")).json();
    const runs = [
      { name: "LongMemEval-S", summary: `${answers.correct} of ${answers.questions} correct`, score: answers.accuracy },
      ...grades.comparisons.filter(run => ["LoCoMo", "EventQA"].includes(run.name)),
      ...grades.beam.map(run => ({ name: "BEAM " + run.tier, score: run.overall,
        summary: `${run.retained} of ${run.questionCount} questions scored` })),
    ];
    const buttons = highlights.getByRole("button");
    assert.equal(await buttons.count(), runs.length);
    await chart.getByRole("button", { name: "Score vs. context" }).click();
    await page.getByRole("link", { name: "Graded answers" }).click();
    const peers = chart.getByRole("switch", { name: "Show competitors" });
    const result = chart.locator("#published-results");
    for (const { name, summary, score } of runs) {
      const button = buttons.filter({ hasText: name });
      const value = name.startsWith("BEAM ") ? score.toFixed(3) : (100 * score).toFixed(1) + "%";
      assert.equal(await button.locator("strong").innerText(), value);
      assert.ok((await button.innerText()).includes(summary));
      await button.press("Enter");
      await chart.getByRole("button", { name: "Scores", pressed: true }).waitFor();
      await result.getByText(summary, { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.id), "comparison-heading");
      if (name === "LongMemEval-S") {
        await peers.uncheck();
        await page.setViewportSize({ width: 320, height: 790 });
        await chart.getByRole("button", { name: "All benchmarks" }).click();
      } else {
        assert.equal(await chart.getByRole("combobox", { name: "Published benchmark" }).inputValue(), name);
        assert.equal(await peers.isChecked(), false);
        assert.ok(await highlights.evaluate(el => el.scrollWidth <= el.clientWidth));
      }
    }
  });

  test("BEAM links open the graded history size and keep prompt counts separate", browserOnly, async t => {
    const page = await openBenchmarks(t);
    const { beam } = await (await get("/benchmark-grades.json")).json();
    const chart = page.locator("#score-comparison");
    const report = page.getByRole("region", { name: "Benchmark results" });
    await chart.getByRole("button", { name: "BEAM", exact: true }).click();
    await chart.getByRole("link", { name: "Ability scores", exact: false }).click();
    await report.getByText(beam.at(-1).overall.toFixed(3), { exact: true }).first().waitFor();
    await page.setViewportSize({ width: 360, height: 800 });
    const tabs = report.getByRole("navigation", { name: "BEAM results" });
    for (const run of beam) {
      await tabs.getByRole("link", { name: run.tier, exact: true }).click();
      const plot = report.getByRole("figure", { name: "BEAM " + run.tier + " ability scores" });
      await plot.waitFor();
      const scores = await plot.locator("span.mono").allTextContents();
      assert.deepEqual(scores.sort(), Object.values(run.byType).map(n => n.toFixed(3)).sort());
      assert.equal(await report.locator("strong").innerText(), run.overall.toFixed(3));
      const method = report.getByText("Method and code", { exact: true });
      await method.click();
      const scorer = report.getByRole("link", { name: "Scoring code at " + run.scoringRevision.slice(0, 8) });
      assert.equal(await scorer.getAttribute("href"),
        "https://github.com/rohitg00/agentmemory/blob/" + run.scoringRevision + "/eval/runner/audit-local.ts");
      assert.equal(await scorer.locator("code").innerText(), run.scoringRevision.slice(0, 8));
      assert.ok(await report.getByText("--reader-max-tokens " + run.readerMaxTokens, { exact: true }).isVisible());
      await method.click();
      assert.ok(await report.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    await tabs.getByRole("link", { name: "Prompts" }).click();
    await report.getByRole("figure", { name: "BEAM Prepared" }).waitFor();
    assert.equal(await report.getByText("Rubric score").count(), 0);
    await page.goBack();
    await report.getByText("Rubric score").waitFor();
  });

  test("each scored comparison keeps AgentMemory visible when competitors are hidden", browserOnly, async t => {
    const page = await openBenchmarks(t);
    const chart = page.locator("#score-comparison");
    const controls = chart.getByRole("group", { name: "Published benchmark" });
    const peers = chart.getByRole("switch", { name: "Show competitors" });
    const panel = chart.locator("#published-results");
    const toggle = (group, name) => group.getByRole("button", { name, exact: true }).click();
    const grades = await (await get("/benchmark-grades.json")).json();
    await toggle(controls, "BEAM");
    const longest = grades.beam.at(-1);
    await chart.getByRole("group", { name: "BEAM history size" })
      .getByRole("button", { name: longest.tier, exact: true, pressed: true }).waitFor();
    await panel.getByText(grades.comparisons.find(c => c.name === "BEAM " + longest.tier).summary, { exact: true }).waitFor();
    await toggle(controls, "PersonaMem");
    await toggle(chart.getByRole("group", { name: "PersonaMem history size" }), "1M");
    await panel.getByText("TreeMem", { exact: false }).first().waitFor();
    await toggle(controls, "MemoryAgentBench");
    await toggle(chart.getByRole("group", { name: "MemoryAgentBench task" }), "ReDial");
    await panel.locator("strong").filter({ hasText: /^Movie recall@5$/ }).waitFor();
    await peers.uncheck();
    await page.setViewportSize({ width: 390, height: 844 });
    const picker = chart.getByRole("combobox", { name: "Published benchmark" });
    for (const run of grades.comparisons) {
      await picker.selectOption(run.name);
      await panel.getByText(run.summary, { exact: true }).waitFor();
      assert.equal(await panel.locator('a[data-own="true"]').count(), 1, run.name);
      assert.ok(await chart.evaluate(el => el.scrollWidth <= el.clientWidth), run.name);
    }
    await toggle(chart, "All benchmarks");
    assert.equal(await panel.locator('a[data-own="false"]').filter({ hasText: "Supermemory" }).count(), 0);
    const measured = panel.getByRole("region", { name: "Measured scores" });
    const rows = grades.comparisons.length + 1;
    assert.equal(await measured.getByRole("link").count(), rows);
    await peers.check();
    await measured.getByText("Highest reported peer", { exact: true }).waitFor();
    assert.equal(await measured.getByRole("link").count(), rows * 2);
    const breakdown = panel.getByText("Results by benchmark", { exact: true });
    assert.equal(await panel.getByRole("button", { name: "EventQA", exact: true }).count(), 0);
    await breakdown.click();
    for (const run of grades.comparisons) {
      await panel.getByRole("button", { name: run.name, exact: true }).waitFor();
      await measured.getByRole("button", { name: "Compare " + run.name, exact: true }).waitFor();
    }
    assert.ok(await chart.evaluate(el => el.scrollWidth <= el.clientWidth));
    await toggle(measured, "Compare EventQA");
    await panel.getByText("Next event accuracy", { exact: true }).first().waitFor();
    assert.equal(await picker.inputValue(), "EventQA");
    await toggle(chart, "All benchmarks");
    await breakdown.press("Enter");
    await toggle(panel, "EnterpriseRAG-Bench");
    assert.equal(await picker.inputValue(), "EnterpriseRAG-Bench");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "comparison-heading");
    assert.ok(await panel.evaluate(el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().top < innerHeight));
  });

  test("the self-hosted model credits agree with the LoCoMo and BEAM receipts", async () => {
    const { locomo, beam } = await (await get("/benchmark-grades.json")).json();
    for (const run of [locomo, ...beam]) {
      assert.match(run.reader.name, /^qwen3\.6:35b-/);
      assert.match(run.judge.name, /^gemma-4-E4B-/);
    }
    const html = await (await get("/benchmarks")).text();
    const summary = text(html.split('id="answer-scores"')[1].split('id="longmemeval-answers"')[0]);
    assert.match(summary, /self-hosted.*Qwen 3\.6 35B.*Gemma 4 E4B/);
    assert.match(summary, /LongMemEval-S.*Claude Sonnet 5\.5.*GPT-4o/);
  });

  test("the Markdown guide reports BEAM coverage only on graded tiers, on the chart scale", async () => {
    const { beam } = await (await get("/benchmark-grades.json")).json();
    const guide = await (await accept("/benchmarks", "text/markdown")).text();
    const rows = guide.split("\n").filter(line => line.startsWith("- BEAM ") && line.includes("Rubric coverage"));
    assert.equal(rows.length, beam.length);
    for (const run of beam) {
      assert.ok(rows.some(row => row.includes(`BEAM ${run.tier} · Rubric coverage · ${run.overall.toFixed(3)} · ${run.retained} of ${run.questionCount} questions scored`)));
    }
  });

  test("the initial score comparison shows LongMemEval-S answers and the reported input size", async () => {
    const path = "/longmemeval-answers.json";
    const [page, data] = await Promise.all([accept("/benchmarks", "text/html"), accept(path, "application/json")]);
    assert.equal(data.status, 200);
    assert.match(data.headers.get("content-type"), /^application\/json/);
    const report = await data.json();
    assert.deepEqual(report, JSON.parse(readFileSync(join(websiteDir, "public", path), "utf8")));
    assert.equal(report.dataset.name, "LongMemEval-S (cleaned)");
    assert.equal(report.reader, "claude-sonnet-5-5");
    assert.equal(report.judge, "gpt-4o-2024-08-06");
    assert.equal(report.comparable, false);
    assert.equal(report.questions, 500);
    assert.equal(report.failed, 0);
    const groups = Object.values(report.byType);
    for (const key of ["questions", "correct", "failed"]) {
      assert.equal(groups.reduce((sum, group) => sum + group[key], 0), report[key], key);
    }
    for (const row of [report, ...groups]) assert.equal(row.accuracy, row.correct / row.questions);
    assert.ok(report.prompt.mean > 0 && report.prompt.mean <= report.prompt.cap);
    assert.match(report.prompt.tokenizer, /o200k_base/);

    const html = await page.text();
    const section = html.match(/<section\b[^>]*id="score-comparison"[\s\S]*?<\/section>/)?.[0] ?? "";
    const shortcut = html.match(/<a\b[^>]*href="#longmemeval-answers"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? "";
    assert.match(text(shortcut), /LongMemEval-S.*accuracy/);
    assert.ok(section.includes('id="longmemeval-answers"'));
    const visible = text(section.replaceAll("<!-- -->", ""));
    const results = [
      (100 * report.accuracy).toFixed(1) + "%", `${report.correct} of ${report.questions}`,
      Math.round(report.prompt.mean).toLocaleString("en-US"),
    ];
    for (const label of ["LongMemEval-S", "Show competitors", "Score vs. context", "AgentMemory", "Supermemory", "94.0%", ...results]) {
      assert.ok(visible.includes(label), label);
    }
    const own = section.match(/<a\b[^>]*href="\/longmemeval-answers\.json"[^>]*>[\s\S]*?<\/a>/g) ?? [];
    assert.ok(own.some(link => text(link).includes("AgentMemory") && text(link).includes(results[0])), "AgentMemory score links to its run");
    assert.ok(section.includes('href="https://supermemory.ai/research/runs/longmemeval/"'));
    const readerInput = Math.round(report.readerPromptTokens / report.questions).toLocaleString("en-US");
    const guides = await Promise.all([accept("/benchmarks", "text/markdown"), get("/llms.txt"), get("/llms-full.txt")]);
    for (const guide of guides) {
      const line = (await guide.text()).split("\n").find(line => line.includes(SITE + "/benchmarks#longmemeval-answers"));
      for (const value of [SITE + path, readerInput, ...results]) {
        assert.ok(line?.includes(value), guide.url + " missing " + value);
      }
    }
  });

  test("full LongMemEval-S and search performance charts match the downloadable comparison", async () => {
    const path = "/retrieval-report.json";
    const [page, data] = await Promise.all([accept("/benchmarks", "text/html"), accept(path, "application/json")]);
    assert.equal(data.status, 200);
    const report = await data.json();
    assert.deepEqual(report, JSON.parse(readFileSync(join(websiteDir, "public", path), "utf8")));
    const html = await page.text();
    const section = html.match(/<section id="retrieval-report"[\s\S]*?<\/section>/)?.[0] ?? "";
    const visible = text(section.replaceAll("<!-- -->", ""));
    assert.ok(section.includes(`href="${path}"`));
    for (const target of ["retrieval-report", "longmemeval-s", "search-performance", "reader-evidence", "longmemeval-v2"]) {
      assert.ok(html.includes(`href="#${target}"`) && section.includes(`id="${target}"`));
    }
    const runs = await (await get("/benchmark-runs.json")).json();
    const table = section.match(/<table aria-label="Questions with every marked turn[\s\S]*?<\/table>/)?.[0] ?? "";
    const rows = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(m => text(m[1].replaceAll("<!-- -->", "")));
    const fmt = n => Math.round(n).toLocaleString("en-US");
    for (const v of runs.readerEvidence.variants) {
      const name = v.reader === "locomo-compact-bge-dated-v1" ? "Dated excerpts + BGE" : v.embeddingPreparation ? "Compact + BGE" : "Timeline";
      const label = v.bench + " " + name + " · " + fmt(v.inputTokens.mean) + " tokens";
      assert.ok(rows.some(row => row.includes(label) && row.includes(fmt(v.complete) + "/" + fmt(v.scorable))), label);
    }
    for (const t of runs.trajectoryEvidence.tiers) {
      for (const v of [t.raw, t.changes]) assert.ok(visible.includes(v.complete + " / " + runs.trajectoryEvidence.eligible));
    }
    for (const sha of [report.baseline, report.candidate]) {
      assert.match(sha, /^[0-9a-f]{40}$/);
      assert.ok(section.includes("/commit/" + sha));
    }
    for (const response of await Promise.all([accept("/benchmarks", "text/markdown"), get("/llms-full.txt"), get("/llms.txt")])) {
      assert.ok((await response.text()).includes(SITE + path), response.url);
    }
    const { coverage, longmemeval, performance } = report;
    const { totals, byType } = longmemeval;
    assert.ok(coverage.some(row => row.label === "LoCoMo multi-hop"));
    const long = coverage.find(row => row.label === "LongMemEval-S");
    for (const field of ["scored", "baseline", "candidate"]) assert.equal(long[field], totals[field]);
    for (const { label, baseline, candidate, scored } of coverage) {
      assert.ok(visible.includes(label));
      for (const count of [baseline, candidate]) {
        assert.ok(Number.isInteger(count) && count >= 0 && count <= scored);
        assert.ok(visible.includes(`${count}/${scored} ${(100 * count / scored).toFixed(2)}%`));
      }
    }
    assert.equal(longmemeval.metric, "recall-all");
    assert.equal(longmemeval.k, 5);
    assert.equal(totals.scored + totals.unscorable, 500, "a smoke run cannot replace the full dataset");
    assert.equal(totals.candidate, totals.both + totals.gains);
    assert.equal(totals.baseline, totals.both + totals.regressions);
    assert.ok(visible.includes((100 * totals.candidate / totals.scored).toFixed(2) + "%"));
    const groups = Object.values(byType);
    for (const key of ["scored", "unscorable", "baseline", "candidate", "gains", "regressions"]) {
      assert.equal(groups.reduce((n, group) => n + group[key], 0), totals[key], key);
    }
    for (const { baseline, candidate, scored } of groups) {
      if (scored) assert.ok(visible.includes(`${baseline}/${scored} ${candidate}/${scored}`));
    }
    for (const workload of ["keyword", "vector"]) {
      const rows = performance.rows.filter(row => row.workload === workload);
      assert.deepEqual(rows.map(r => r.metric).sort(), ["cpuMsPerQuery", "p50Ms", "p95Ms", "retainedMiB", "writeCpuMsPer1k"]);
      for (const { metric, baseline, candidate } of rows) {
        assert.ok([baseline, candidate].every(n => Number.isFinite(n) && n > 0));
        const unit = metric === "retainedMiB" ? " MiB" : " ms";
        assert.ok(visible.includes(baseline.toPrecision(3) + unit + " " + candidate.toPrecision(3) + unit), workload + " " + metric);
      }
    }
  });

  test("multi-hop results link to the study and preserve the paired counts", async () => {
    const dataPath = "/multi-hop-evidence.json";
    const [home, vs, page, md, full, data] = await Promise.all([
      accept("/", "text/html"), accept("/vs", "text/html"), accept("/benchmarks", "text/html"),
      accept("/benchmarks", "text/markdown"), get("/llms-full.txt"), accept(dataPath, "application/json"),
    ]);
    for (const res of [home, vs, page, md, full, data]) assert.equal(res.status, 200, res.url);
    for (const res of [home, vs]) assert.ok((await res.text()).includes('href="/benchmarks#multi-hop"'), res.url);
    const html = await page.text();
    assert.ok(html.includes('id="multi-hop"'));
    assert.ok(html.includes('href="/research/multi-hop-evidence"'));
    for (const res of [md, full]) assert.ok((await res.text()).includes(dataPath), res.url);

    assert.match(data.headers.get("content-type"), /^application\/json/);
    const { primary, earlier, localFollowUp } = await data.json();
    const { n, budgets, readers, localReaders } = primary;
    assert.equal(n, 450);
    assert.deepEqual(Object.fromEntries(budgets.map(({ tokens, before, after }) => [tokens, [before, after]])), {
      128: [279, 277], 200: [363, 369], 400: [418, 420],
    });
    for (const { tokens, before, after, gained, lost } of budgets) {
      assert.equal(after - before, gained - lost, String(tokens));
    }
    assert.deepEqual(Object.fromEntries(readers.map(({ name, before, after }) => [name, [before, after]])), {
      "GPT-6.3 Astra": [277, 278], "Claude Fable 5.2": [286, 292],
    });

    const rates = { "GPT-4.1 mini": [0.4, 1.6], "Claude Haiku 4.5": [1, 5] };
    const names = (rows) => rows.map((r) => r.name).sort();
    assert.deepEqual(names(localReaders), ["Qwen3 0.6B", "Qwen3 1.7B"]);
    assert.equal(earlier.n, 200);
    assert.deepEqual(names(earlier.readers), Object.keys(rates).sort());
    const studyHtml = html.match(/<section id="multi-hop"[\s\S]*?<\/section>/)?.[0] ?? "";
    const tables = studyHtml.replace(/<!--[\s\S]*?-->/g, "").match(/<table\b[\s\S]*?<\/table>/g) ?? [];
    function checkTable(count, expected) {
      const table = tables.find((t) => text(t).includes(`${count} questions`));
      assert.ok(table, `reader table for ${count} questions`);
      const rows = [...table.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)]
        .filter(([row]) => row.includes("<td")).map(([row]) => text(row).trim());
      assert.deepEqual(rows.sort(), expected.map(({ name, correct, inputTokens, usdPerThousand }) => {
        const exact = `${correct} (${(100 * correct / count).toFixed(1)}%)`;
        const cost = usdPerThousand === undefined ? "Local" : "$" + usdPerThousand.toFixed(2);
        return `${name} ${exact} ${Math.round(inputTokens / count)} ${cost}`;
      }).sort());
    }
    const at200 = (rows) => rows.find((r) => r.tokens === 200);
    checkTable(n, [
      ...localReaders.map(({ name, compact }) => ({ name, ...at200(compact) })),
      ...readers.map((r) => ({ ...r, correct: r.after })),
    ]);
    checkTable(earlier.n, earlier.readers.map(({ name, budgets }) => ({ name, ...at200(budgets) })));

    function checkCounts({ correct, incomplete, inputTokens, outputTokens }, count) {
      assert.ok([correct, incomplete, inputTokens, outputTokens].every((v) => Number.isInteger(v) && v >= 0));
      assert.ok(correct + incomplete <= count);
    }
    function checkBudgets(rows, count) {
      assert.deepEqual(rows.map((r) => r.tokens).sort((a, b) => a - b), [128, 200, 400]);
      for (const row of rows) checkCounts(row, count);
    }
    for (const { name, standard, compact } of localReaders) {
      checkBudgets(standard, n);
      checkBudgets(compact, n);
      for (const { inputTokens, maxInputTokens, f1 } of [...standard, ...compact]) {
        assert.ok(Number.isInteger(maxInputTokens) && maxInputTokens >= inputTokens / n);
        assert.ok(Number.isFinite(f1) && f1 >= 0 && f1 <= 1);
      }
      for (const row of compact) {
        assert.ok(row.inputTokens < standard.find((r) => r.tokens === row.tokens).inputTokens, name);
      }
    }

    const { n: sample, results } = localFollowUp;
    assert.equal(sample, 300);
    assert.deepEqual(localFollowUp.rows, [3500, 3799]);
    assert.equal(localFollowUp.assistantPrefix, "Answer:");
    assert.equal(results.length, 6);
    for (const tokens of [128, 200, 400]) {
      const pair = results.filter((r) => r.tokens === tokens);
      assert.deepEqual(names(pair), names(localReaders));
      assert.equal(pair[0].support, pair[1].support);
      for (const { name, support, standard, compact, prefill, gained, lost } of pair) {
        const label = name + " at " + tokens;
        assert.ok([support, gained, lost].every((v) => Number.isInteger(v) && v >= 0 && v <= sample), label);
        for (const run of [standard, compact, prefill]) {
          checkCounts(run, sample);
          assert.ok(Number.isFinite(run.f1) && run.f1 >= 0 && run.f1 <= 1, label);
        }
        assert.equal(prefill.inputTokens - compact.inputTokens, 2 * sample, label);
        assert.ok(lost <= compact.correct && gained <= sample - compact.correct, label);
        assert.equal(prefill.correct - compact.correct, gained - lost, label);
      }
    }

    function checkCost(name, { inputTokens, outputTokens, usdPerThousand }, count, [inputRate, outputRate]) {
      const expected = (inputTokens * inputRate + outputTokens * outputRate) / 1_000_000 * 1_000 / count;
      assert.ok(Math.abs(usdPerThousand - expected) <= 1e-6, name);
    }
    for (const reader of readers) checkCost(reader.name, reader, n, [8, 40]);
    for (const { name, budgets } of earlier.readers) {
      checkBudgets(budgets, earlier.n);
      for (const row of budgets) checkCost(name, row, earlier.n, rates[name]);
    }
  });

  test("HTML, Markdown and homepage agree on the headline and the open-ended regression", async () => {
    const [page, agent, home] = await Promise.all([
      accept("/benchmarks", "text/html"), accept("/benchmarks", "text/markdown"), accept("/", "text/html"),
    ]);
    assert.equal(page.status, 200);
    assert.equal(agent.status, 200);
    assert.match(page.headers.get("content-type"), /^text\/html/);
    assert.match(agent.headers.get("content-type"), /^text\/markdown/);
    assert.ok(varyIncludesAccept(agent));
    const [html, md, homepage] = await Promise.all([page.text(), agent.text(), home.text()]);
    assert.ok(html.includes('href="/benchmark-runs.json"'));
    assert.ok(md.includes(`${SITE}/benchmark-runs.json`));
    assert.ok(homepage.includes('href="/benchmarks"'));
    for (const suite of runs.suites) {
      assert.ok(text(html).includes(suite.name), suite.name);
      for (const view of suite.views) {
        const line = md.split("\n").find((l) => l.includes(`/benchmarks#${suite.id}/${view.id})`));
        assert.ok(line?.includes(`${view.n} ${view.unit}`), suite.name);
        if (suite.mode === "check") assert.doesNotMatch(line, /%|accuracy/i);
      }
    }

    const atm = runs.suites.find((s) => s.id === "atmbench");
    const { all, open } = Object.fromEntries(atm.views.map((v) => [v.id, v.values]));
    const pct = (fraction) => (fraction * 100).toFixed(2) + "%";
    const hybrid = atm.rows.findIndex((r) => r.label === "Local hybrid");
    const bm25 = atm.rows.findIndex((r) => r.label === "Scoped BM25");
    assert.ok(all[hybrid] > all[bm25] && open[hybrid] < open[bm25]);
    assert.ok(text(html).includes(pct(all[hybrid])));
    assert.ok(homepage.includes('href="/benchmarks#atmbench/open"'));
    for (const score of [all[hybrid], open[hybrid], open[bm25]]) {
      assert.ok(text(homepage).includes(pct(score)), pct(score));
      assert.ok(md.includes(pct(score)), pct(score));
    }
  });
});

describe("agent-friendly 404", () => {
  test("Markdown 404 keeps the status and explains where to go", async () => {
    const res = await accept("/some-missing-path", "text/markdown");
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.ok(varyIncludesAccept(res));
    const body = await res.text();
    assert.ok(body.length >= 20);
    assert.match(body, /404/);
    for (const link of [`${SITE}/llms.txt`, `${SITE}/sitemap.xml`, `${SITE}/docs`]) assert.ok(body.includes(link), link);
  });

  test("unknown dotted paths get the agent-facing 404", async () => {
    const markdown = await accept("/missing.md", "text/markdown");
    assert.equal(markdown.status, 404);
    assert.match(markdown.headers.get("content-type"), /^text\/markdown/);
    const json = await accept("/missing.json", "application/json");
    assert.equal(json.status, 404);
    assert.match(json.headers.get("content-type"), /^application\/problem\+json/);
    assert.equal((await json.json()).code, "not_found");
  });

  test("static files are still served", async () => {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else files.push(`/${relative(join(websiteDir, "public"), path).split(sep).join("/")}`);
      }
    };
    walk(join(websiteDir, "public"));
    for (const path of [...files, "/llms.txt", "/llms-full.txt", "/robots.txt", "/sitemap.xml"]) {
      const res = await accept(path, "application/json", { method: "HEAD" });
      assert.equal(res.status, 200, path);
    }
  });

  test("HTML 404 is unchanged for browsers", async () => {
    const res = await accept("/some-missing-path", "text/html");
    assert.equal(res.status, 404);
    assert.match(res.headers.get("content-type"), /^text\/html/);
  });
});

describe("JSON errors", () => {
  const shape = (body, path) => {
    assert.deepEqual(Object.keys(body).sort(), ["code", "detail", "docs", "instance", "resolution", "status", "title", "type"]);
    assert.equal(body.type, "about:blank");
    assert.equal(body.title, "Not Found");
    assert.equal(body.status, 404);
    assert.equal(body.code, "not_found");
    assert.equal(body.instance, path);
    assert.ok(body.detail.includes(path));
    assert.ok(body.resolution.includes("/openapi.json"));
    assert.equal(body.docs, `${SITE}/docs`);
  };

  test("/api/* returns a JSON 404 for any method and Accept", async () => {
    for (const [path, init] of [
      ["/api/nope", { headers: { accept: "application/json" } }],
      ["/api/v1/memories", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }],
      ["/api", {}],
      ["/api/bundle.js", { headers: { accept: "application/json" } }],
    ]) {
      const res = await get(path, init);
      assert.equal(res.status, 404, path);
      assert.match(res.headers.get("content-type"), /^application\/problem\+json/);
      shape(await res.json(), path);
    }
  });

  test("unknown paths answer JSON when JSON is preferred", async () => {
    for (const path of ["/missing-page", "/openapi.yaml"]) {
      const res = await accept(path, "application/json");
      assert.equal(res.status, 404, path);
      assert.match(res.headers.get("content-type"), /^application\/problem\+json/, path);
      shape(await res.json(), path);
    }
  });

  test("known pages ignore Accept: application/json", async () => {
    const res = await accept("/security", "application/json");
    assert.equal(res.status, 200);
  });
});

describe("OpenAPI and API catalog", () => {
  test("/openapi.json is an OpenAPI 3.1 description of the local REST API", async () => {
    const res = await get("/openapi.json");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^application\/json/);
    const spec = await res.json();
    assert.equal(spec.openapi, "3.1.0");
    assert.deepEqual(spec.servers.map((s) => s.url), ["http://localhost:3111"]);
    assert.match(spec.info.description, /self-hosted/);
    assert.deepEqual(spec.security, [{ bearerAuth: [] }]);
    assert.equal(spec.components.securitySchemes.bearerAuth.scheme, "bearer");
    assert.match(spec.components.securitySchemes.bearerAuth.description, /AGENTMEMORY_SECRET/);
    assert.equal(spec.components.securitySchemes.workspaceBearerAuth.type, "http");
    assert.equal(spec.components.securitySchemes.workspaceBearerAuth.scheme, "bearer");
    for (const [method, path] of [
      ["post", "/agentmemory/workspace"],
      ["post", "/agentmemory/workspace/mcp"],
      ["get", "/agentmemory/workspace/mcp"],
      ["delete", "/agentmemory/workspace/mcp"],
    ]) {
      assert.deepEqual(spec.paths[path][method].security, [{ workspaceBearerAuth: [] }], `${method} ${path} requires a workspace token`);
    }
    const ids = new Set();
    let operations = 0;
    for (const [path, item] of Object.entries(spec.paths)) {
      assert.ok(path.startsWith("/agentmemory/"), path);
      for (const [method, op] of Object.entries(item)) {
        operations++;
        assert.ok(!ids.has(op.operationId), `duplicate ${op.operationId}`);
        ids.add(op.operationId);
        assert.ok(op.description?.length > 10, `${method} ${path} description`);
        assert.ok(Object.keys(op.responses).length > 0);
        for (const param of op.parameters ?? []) assert.ok(param.schema?.type, `${method} ${path} ${param.name} type`);
        for (const [status, response] of Object.entries(op.responses)) {
          if (Number(status) < 400) continue;
          for (const [type, media] of Object.entries(response.content)) {
            if (type === "application/json") assert.match(media.schema.$ref, /^#\/components\/schemas\/(Error|JsonRpcError)$/);
            else assert.match(type, /^text\//, `${method} ${path} ${status}`);
          }
        }
        const secured = (op.security ?? spec.security).length > 0;
        if (secured) assert.ok(op.responses["401"], `${method} ${path} documents 401`);
      }
    }
    const expected = JSON.parse(readFileSync(join(websiteDir, "public", "openapi.json"), "utf8"));
    assert.deepEqual(operationPairs(spec), operationPairs(expected));
    assert.equal(operations, operationPairs(expected).length);
    assert.equal(spec.paths["/agentmemory/livez"].get.security.length, 0);
  });

  test("/.well-known/api-catalog is an RFC 9727 linkset", async () => {
    const res = await get("/.well-known/api-catalog");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"');
    const catalog = await res.json();
    assert.ok(Array.isArray(catalog.linkset));
    const [self, api] = catalog.linkset;
    assert.equal(self.anchor, `${SITE}/.well-known/api-catalog`);
    assert.ok(self.item.length > 0 && self.item.every((i) => typeof i.href === "string"));
    assert.equal(api.anchor, self.item[0].href);
    assert.equal(api["service-desc"][0].href, `${SITE}/openapi.json`);
    assert.ok(self.item.some((i) => i.href === `${api.anchor}/livez`));
    const spec = await get("/openapi.json");
    assert.equal(spec.headers.get("content-type").split(";")[0].toLowerCase(), api["service-desc"][0].type);
    assert.equal(res.headers.get("link"), `<${SITE}/.well-known/api-catalog>; rel="api-catalog"`);
    const head = await get("/.well-known/api-catalog", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("link"), `<${SITE}/.well-known/api-catalog>; rel="api-catalog"`);
    assert.equal(await head.text(), "");
  });
});

describe("agent setup guides", () => {
  test("directory, HTML, Markdown and JSON agree on every setup without client rendering", async () => {
    const [directory, markdown, index] = await Promise.all(
      ["/agents", "/agents.md", "/llms.txt"].map((path) => get(path).then((r) => r.text())),
    );
    assert.equal(markdown, await (await accept("/agents", "text/markdown")).text());
    const entries = catalog.agents;
    assert.deepEqual([...directory.matchAll(/data-agent="([^"]+)"/g)].map((m) => m[1]), entries.map((a) => a.id));
    const links = directory.match(/<a\b[^>]*\bdata-agent="[^"]+"[^>]*>/gi) ?? [];
    assert.equal(links.length, entries.length);
    for (const link of links) assert.doesNotMatch(link, /\btabindex="-1"/i, link);
    const list = jsonLd(directory).find((x) => x["@type"] === "ItemList");
    assert.deepEqual(list.itemListElement.map((item) => item.url), entries.map((a) => a.url));
    for (const agent of entries) {
      const path = "/agents/" + agent.id;
      assert.equal(agent.url, SITE + path);
      assert.equal(agent.markdown, SITE + path + ".md");
      assert.ok(directory.includes(`href="${path}"`), path);
      assert.ok(markdown.includes(agent.markdown) && index.includes(agent.markdown), path);
      const [page, md, direct] = await Promise.all([get(path), accept(path, "text/markdown"), get(path + ".md")]);
      for (const res of [page, md, direct]) assert.equal(res.status, 200, path);
      for (const res of [md, direct]) assert.match(res.headers.get("content-type"), /^text\/markdown/);
      const html = await page.text();
      const article = jsonLd(html).find((x) => x["@type"] === "TechArticle");
      assert.equal(article.url, agent.url);
      assert.ok(text(html).includes(article.headline), path);
      assert.ok(html.includes(`type="text/markdown" href="${agent.markdown}"`), path);
      const body = await md.text();
      assert.equal(body, await direct.text());
      assert.ok(body.includes("# " + article.headline), path);
      const visible = text(html).replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&gt;", ">").replaceAll("&lt;", "<");
      for (const value of [catalog.server.command, agent.setup.value, agent.mcpAlternative?.value, agent.optionalSkills, agent.legacyGeminiExtension].filter(Boolean)) {
        assert.ok(body.includes(value), path);
        assert.ok(visible.replace(/\s/g, "").includes(value.replace(/\s/g, "")), path);
      }
    }
  });

  test("in-app commands, plugin alternatives and invalid slugs", async () => {
    const byId = Object.fromEntries(catalog.agents.map((agent) => [agent.id, agent]));
    assert.equal(byId["kimi-code-cli"].setup.type, "in-app");
    assert.match(byId["kimi-code-cli"].setup.value, /^\/plugins install /);
    assert.equal(byId["kimi-code-cli"].mcpAlternative.type, "configuration");
    assert.match(byId["grok-build-tui"].setup.value, /^grok plugin install .*#integrations\/grok --trust$/);
    assert.match(byId["grok-build"].setup.value, /connect cursor$/);
    assert.match(byId.qwen.setup.value, /^qwen extensions install /);
    assert.match(byId["antigravity-cli"].legacyGeminiExtension, /^gemini extensions install /);
    for (const path of ["/agents/unknown", "/agents/unknown.md", "/agents/index.md"]) {
      assert.equal((await get(path)).status, 404, path);
      assert.equal((await accept(path, "text/markdown")).status, 404, path);
    }
  });

  test("Rovo CLI connects with capture hooks and Rovo Dev CLI keeps a manual MCP entry", async () => {
    const rovo = catalog.agents.find((agent) => agent.id === "rovo-cli");
    assert.ok(rovo, "rovo-cli");
    assert.match(rovo.description, /~\/\.rovo\/mcp\.json, the file rovo mcp opens/);
    assert.match(rovo.description, /eventHooks in ~\/\.rovo\/config\.yml/);
    assert.equal(rovo.setup.type, "terminal");
    assert.match(rovo.setup.value, / connect rovo-cli --with-hooks$/);
    const dev = catalog.agents.find((agent) => agent.id === "rovo-dev-cli");
    assert.ok(dev, "rovo-dev-cli");
    assert.match(dev.description, /^Run acli rovodev mcp to edit ~\/\.rovodev\/mcp\.json\./);
    assert.equal(dev.setup.type, "configuration");
    const entry = { mcpServers: { agentmemory: { transport: "stdio", command: "npx", args: ["-y", "@agentmemory/mcp"] } } };
    assert.deepEqual(JSON.parse(dev.setup.value), entry);
    for (const path of ["/agents/rovo-dev-cli", "/agents/rovo-dev-cli.md"]) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      assert.ok((await res.text()).replaceAll("&quot;", '"').includes('"transport": "stdio"'), path);
    }
  });
});

describe("structured data, canonical URLs and discovery", () => {
  test("the site uses one fixed dark logo for navigation, footer and icons", async () => {
    const html = await accept("/", "text/html").then((res) => res.text());
    for (const tag of ["header", "footer"]) {
      const section = html.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`))?.[1];
      assert.match(section, /<img [^>]*src="\/icon\.svg"/, tag);
    }
    for (const rel of ["icon", "apple-touch-icon"]) {
      assert.ok(html.includes(`rel="${rel}" href="/icon.svg"`), rel);
    }
    const icon = await get("/icon.svg");
    assert.equal(icon.status, 200);
    const svg = await icon.text();
    assert.match(svg, /<rect [^>]*fill="#1a1a1a"/i);
    assert.doesNotMatch(svg, /currentColor|prefers-color-scheme|var\(/i);
    const legacy = await get("/logo.svg");
    assert.equal(legacy.status, 308);
    assert.equal(new URL(legacy.headers.get("location"), base).pathname, "/icon.svg");
  });

  test("homepage JSON-LD describes the software and the organisation", async () => {
    const html = await accept("/", "text/html").then((r) => r.text());
    const graph = jsonLd(html).flatMap((d) => d["@graph"] ?? [d]);
    const byType = Object.fromEntries(graph.map((n) => [n["@type"], n]));
    const app = byType.SoftwareApplication;
    assert.equal(app.name, "agentmemory");
    assert.equal(app.url, SITE);
    assert.equal(app.applicationCategory, "DeveloperApplication");
    assert.equal(app.offers.price, "0");
    assert.equal(app.installUrl, "https://www.npmjs.com/package/@agentmemory/agentmemory");
    assert.match(app.softwareRequirements, /Node\.js 20/);
    assert.ok(app.sameAs.includes("https://github.com/rohitg00/agentmemory"));
    assert.match(app.keywords, /persistent memory/);
    assert.equal(byType.SoftwareSourceCode.codeRepository, "https://github.com/rohitg00/agentmemory");
    const org = byType.Organization;
    assert.equal(org.url, SITE);
    assert.equal(org.logo, `${SITE}/icon.svg`);
    assert.equal(org.contactPoint.url, "https://github.com/rohitg00/agentmemory/issues/new");
    for (const invented of ["address", "telephone", "email"]) {
      assert.equal(org[invented], undefined);
      assert.equal(org.contactPoint[invented], undefined);
    }
    assert.ok(byType.FAQPage);
  });

  test("the homepage shows local defaults and offers self-hosted and team examples", async () => {
    const home = await (await get("/")).text();
    const local = home.match(/<section id="local"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(local, /aria-pressed="true"[^>]*>Local</);
    assert.match(local, /href="[^"]+\/tree\/main\/deploy"/);
    assert.match(local, /href="[^"]+#mcp-server"/);
    assert.doesNotMatch(local, /0 bytes sent|Everything runs inside your machine/);
  });

  test("both viewer themes have a poster and a seekable tour", async () => {
    for (const base of ["/demo", "/demo-light"]) {
      const poster = await get(`${base}-poster.jpg`, { method: "HEAD" });
      assert.equal(poster.status, 200, base);
      assert.match(poster.headers.get("content-type"), /^image\/jpeg/);

      const video = await get(`${base}.mp4`, { headers: { Range: "bytes=0-31" } });
      assert.equal(video.status, 206, base);
      assert.match(video.headers.get("content-type"), /^video\/mp4/);
      assert.equal(Buffer.from(await video.arrayBuffer()).toString("ascii", 4, 8), "ftyp");
    }
  });

  test("the demo stays on the homepage and its fallback waits for playback", async () => {
    const home = await (await get("/")).text();
    const dialog = home.match(/<dialog[^>]*aria-label="AgentMemory demo"[\s\S]*?<\/dialog>/)?.[0] ?? "";
    assert.match(dialog, /aria-label="Close video"/);
    assert.doesNotMatch(dialog, /<(?:video|iframe|a)\b/);
    assert.doesNotMatch(home, /youtube(?:-nocookie)?\.com|youtu\.be|href="[^"]*AgentMemory\.mp4"/i);
    const fallback = home.match(/<noscript><figure[^>]*id="demo-film"[\s\S]*?<\/noscript>/)?.[0] ?? "";
    assert.match(fallback, /<video[^>]*preload="none"/);
    assert.match(fallback, /<source[^>]*AgentMemory\.mp4"[^>]*type="video\/mp4"/);
    assert.match(fallback, /<track[^>]*kind="captions"[^>]*src="\/demo-film\.en\.vtt"/);
    const captions = await get("/demo-film.en.vtt");
    assert.match(captions.headers.get("content-type"), /^text\/vtt/);
    assert.match(await captions.text(), /^WEBVTT\n/);
  });

  test("setup commands work without assuming a global CLI install", async () => {
    const home = await (await get("/")).text();
    const hero = home.match(/<main[^>]*>\s*<section[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    const heading = text(hero.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "");
    assert.match(heading, /Persistent memory across your agents/);
    assert.match(heading, /Switch agents.*Keep your context/);
    assert.match(hero, /id="pause-motion"/);
    assert.match(hero, /Copy install command.*?Copy skills command/s);
    assert.match(text(hero), /No API key required/);
    assert.match(text(hero), /Claude Code saves the fix.*Codex picks up the work.*Grok Build checks the change/);
    assert.match(text(hero), /src\/auth\/refresh\.ts.*npm test -- auth/);
    const views = [...hero.matchAll(/<button[^>]*aria-pressed="(true|false)"[^>]*aria-controls="hero-demo"[^>]*>(.*?)<\/button>/gs)];
    assert.deepEqual(views.map(([, pressed, label]) => [text(label).trim(), pressed]), [
      ["Viewer tour", "true"],
      ["Agent handoff", "false"],
    ]);
    assert.match(hero, /Recorded tour/);
    assert.doesNotMatch(hero, /<video\b/, "wait for the site theme before requesting a video");
    const agents = home.match(/<section[^>]*aria-label="Supported agents and clients"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(agents, /href="\/agents"/);
    const guides = new Set(catalog.agents.map(agent => new URL(agent.url).pathname));
    const links = [...agents.matchAll(/href="(\/agents\/[^"]+)"/g)];
    assert.equal(links.length, (agents.match(/<li[ >]/g) ?? []).length);
    for (const [, href] of links) assert.ok(guides.has(href), href);
    assert.doesNotMatch(agents, /<button\b/);
    assert.match(agents, /<ul[^>]+tabindex="0"/i);
    assert.match(agents, /<ul[^>]+aria-hidden="true"/);
    const duplicate = agents.slice(agents.lastIndexOf("<ul"));
    assert.ok([...duplicate.matchAll(/<a [^>]+>/g)].every(([tag]) => /tabindex="-1"/i.test(tag)));
    const order = ['aria-label="Supported agents and clients"', 'aria-label="Project numbers"', 'Featured in', 'id="benchmarks"'];
    const positions = order.map(label => home.indexOf(label));
    assert.ok(positions.every((p, i) => p >= 0 && (!i || p > positions[i - 1])), positions.join(", "));
    assert.ok(hero.replaceAll("<wbr/>", "").includes("npx skills add rohitg00/agentmemory"));
    const install = home.match(/<section id="install"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(install, /<button[^>]+id="connect-agent"[^>]+aria-expanded="false"/);
    assert.match(install, /role="combobox"[^>]+aria-controls="connect-agent-list"/);
    assert.match(install, /id="connect-agent-list"[^>]+role="listbox"/);
    const options = [...install.matchAll(/role="option"[^>]+data-connect="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(options.length, new Set(options).size);
    assert.ok(options.length);
    const directory = await (await get("/agents")).text();
    const commands = [...directory.matchAll(/<a[^>]+data-connect="([^"]+)"/g)].map((m) => m[1]);
    assert.match(directory, /id="setup-guide"/);
    assert.match(directory, /Verify recall/);
    for (const setup of [install, directory]) {
      assert.ok(setup.includes('aria-label="Copy npx skills add rohitg00/agentmemory"'));
      assert.ok(setup.includes("github.com/rohitg00/agentmemory/tree/main/plugin/skills"));
    }
    assert.match(directory, /id="client-examples"/);
    assert.deepEqual(new Set(commands), new Set(options));
    const ids = (html) => [...html.matchAll(/data-agent="([^"]+)"/g)].map((m) => m[1]);
    const entries = ids(directory);
    assert.equal(entries.length, new Set(entries).size);
    assert.ok(entries.length >= 50);
    assert.deepEqual(ids(install), entries);
    assert.ok(text(agents).includes(`${Math.floor(entries.length / 10) * 10}+ agents and clients`));
    assert.ok(text(agents).includes(`Browse all ${entries.length} setups`));
    assert.match(text(agents), /Grok Build.*Antigravity CLI/);
    assert.doesNotMatch(text(agents), /Gemini CLI|Cursor/);
    for (const id of ["grok-build", "grok-build-tui", "antigravity", "antigravity-cli", "vs-code", "amp"]) {
      assert.ok(entries.includes(id), id);
    }
    const reference = readFileSync(join(repoRoot, "plugin/skills/agentmemory-agents/REFERENCE.md"), "utf8");
    const adapters = [...reference.matchAll(/^\| [^|]+ \| \`([^\`]+)\` \|/gm)].map((m) => m[1]);
    // OpenHuman has manual REST setup. Legacy Gemini CLI lives inside the Antigravity CLI guide.
    assert.deepEqual(new Set(commands.map((cmd) => cmd.split(" ")[0])),
      new Set(adapters.filter((id) => id !== "openhuman" && id !== "gemini-cli")));
    const guide = await (await get("/llms-full.txt")).text();
    for (const id of entries) assert.ok(guide.includes("/agents/" + id + ")"), id);
    for (const content of [text(install), text(directory), guide]) {
      assert.match(content, /Merge this JSON at the root.*If mcpServers already exists, add only its agentmemory entry\./);
    }
    assert.match(guide, /Grok Build\].*connect cursor`/);
    assert.match(guide, /Grok Build TUI\].*grok mcp add agentmemory -- npx -y @agentmemory\/mcp/);
    assert.match(guide, /Antigravity CLI\].*connect antigravity-cli --with-hooks/);
    assert.doesNotMatch(guide, /@latest connect grok/);
    assert.ok(install.includes('aria-label="Copy npx -y @agentmemory/agentmemory@latest connect ' + options[0] + '"'));
    assert.match(install, /<details[^>]*id="client-examples"/);
    assert.doesNotMatch(install, /<details[^>]* open/);
  });

  test("file import examples in the source picker and agent guides agree", async () => {
    const guide = "https://github.com/rohitg00/agentmemory/blob/main/docs/import.md";
    const [home, cases, index, full, markdown] = await Promise.all(
      ["/", "/use-cases", "/llms.txt", "/llms-full.txt", "/index.md"].map((path) => get(path).then((r) => r.text())),
    );
    for (const html of [home, cases]) assert.ok(html.includes(`href="${guide}"`));
    assert.match(cases, /<label[^>]*for="uc-import-source"/);
    const picker = cases.match(/<select[^>]*id="uc-import-source"[^>]*>[\s\S]*?<\/select>/)?.[0] ?? "";
    const options = [...picker.matchAll(/<option[^>]*value="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(options).size, options.length);
    for (const source of ["json", "jsonl", "csv", "agentmemory", "markdown", "text", "codex", "claude-code", "messages"]) {
      assert.ok(options.includes(source), source);
    }
    assert.match(cases, /aria-label="Copy file preview command"/);
    const preview = "agentmemory import json memories.json --project acme-api --dry-run --json";
    assert.ok(text(cases).includes(preview));
    assert.doesNotMatch(text(cases), /@latest import /);
    for (const doc of [index, full, markdown]) {
      assert.ok(doc.includes(guide) && doc.includes(preview));
      assert.match(doc, /--require-on-device/);
      assert.match(doc, /POST \/agentmemory\/import/);
    }
    for (const doc of [full, markdown]) {
      const sources = [...doc.matchAll(/`agentmemory import ([a-z-]+) [^\s]+ --project acme-api --dry-run --json`/g)];
      assert.deepEqual(new Set(sources.map((m) => m[1])), new Set(options));
    }
  });

  test("Entire checkpoint previews stay separate from published transcript imports", async () => {
    const guide = "https://github.com/rohitg00/agentmemory/tree/main/integrations/entire";
    const preview = "agentmemory import entire --dry-run";
    const [home, cases] = await Promise.all(["/", "/use-cases"].map((path) => get(path).then((r) => r.text())));
    assert.ok(home.includes(`href="${guide}"`), "homepage guide");
    assert.ok(cases.includes(`href="${guide}"`), "use cases guide");
    const examples = text(cases);
    assert.match(examples, /@latest import-jsonl\b/);
    assert.ok(examples.includes(preview));
    assert.doesNotMatch(examples, /@latest import entire\b/);
    for (const path of ["/llms.txt", "/llms-full.txt", "/index.md"]) {
      const doc = await get(path).then((r) => r.text());
      const paragraph = doc.split("\n\n").find((part) => part.includes(preview)) ?? "";
      assert.ok(paragraph.includes(guide), path);
      assert.match(paragraph, /AgentMemory 0\.9\.39 or later/, path);
      assert.doesNotMatch(paragraph, /source build|build from source/i, path);
    }
  });

  test("the homepage provides all five stages of the memory example without scroll scripting", async () => {
    const home = await (await get("/")).text();
    const demo = home.match(/<section id="how"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.equal((demo.match(/aria-pressed=/g) ?? []).length, 5);
    assert.equal((demo.match(/aria-pressed="true"/g) ?? []).length, 1);
    assert.match(demo, /id="memory-example"/);
    assert.match(text(demo), /Session tokens expire after 15 minutes/);
    assert.match(text(demo), /A different agent picks up the fix/);
    assert.doesNotMatch(demo, /data-pin=/);
  });

  test("homepage headings do not skip levels and start with one h1", async () => {
    const html = await accept("/", "text/html").then((r) => r.text());
    const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
    assert.equal(levels[0], 1);
    assert.equal(levels.filter((l) => l === 1).length, 1);
    levels.reduce((prev, level) => {
      assert.ok(level <= prev + 1, `h${prev} followed by h${level}`);
      return level;
    });
  });

  test("every page uses the www origin for canonical and og:url, and keeps og:image", async () => {
    for (const path of pageRoutes()) {
      const res = await accept(path, "text/html");
      assert.equal(res.status, 200, path);
      const html = await res.text();
      const expected = externalCanonical(path) ?? (path === "/" ? SITE : `${SITE}${path}`);
      assert.ok(html.includes(`<link rel="canonical" href="${expected}"/>`), `${path} canonical`);
      assert.ok(html.includes(`<meta property="og:url" content="${expected}"/>`), `${path} og:url`);
      const image = metaContent(html, "property", "og:image");
      assert.ok(image?.startsWith(path === "/" ? `${SITE}/opengraph-image` : `${SITE}/og?`), `${path} og:image ${image}`);
      assert.match(html, /<html lang="en"/);
      assert.ok(html.includes('id="page-start"') && html.includes('href="#page-start"'), path);
      assert.ok(html.includes('aria-label="Primary"') && html.includes('id="primary-links"'), path);
      assert.ok(html.includes('href="#after-nav"') && html.includes('id="after-nav"'), path);
    }
  });

  test("sitemap, robots and llms.txt only name the www origin", async () => {
    const [sitemap, robots, llms, full] = await Promise.all(
      ["/sitemap.xml", "/robots.txt", "/llms.txt", "/llms-full.txt"].map((p) => get(p).then((r) => r.text())),
    );
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.ok(locs.length > 5 && locs.every((l) => l.startsWith(SITE)));
    for (const path of pageRoutes()) {
      const url = path === "/" ? SITE : `${SITE}${path}`;
      if (externalCanonical(path)) assert.ok(!locs.includes(url), `sitemap leaves out ${path}, whose canonical is elsewhere`);
      else assert.ok(locs.includes(url), `sitemap lists ${path}`);
    }
    assert.match(robots, /Sitemap: https:\/\/www\.agent-memory\.dev\/sitemap\.xml/);
    for (const doc of [sitemap, robots, llms, full]) assert.ok(!/https:\/\/agent-memory\.dev/.test(doc));
  });

  test("llms.txt says when to use agentmemory and how to call it", async () => {
    const llms = await get("/llms.txt").then((r) => r.text());
    assert.match(llms, /^# agentmemory\n\n> /);
    assert.match(llms, /\*\*When to use agentmemory\*\*/);
    assert.ok(llms.includes("npm install -g @agentmemory/agentmemory@latest"));
    assert.ok(llms.includes("`agentmemory connect <agent>`"));
    assert.ok(llms.includes("npx skills add rohitg00/agentmemory"));
    assert.ok(llms.includes("memory_smart_search"));
    assert.ok(llms.includes(`${SITE}/openapi.json`));
    assert.ok(llms.includes("https://github.com/rohitg00/agentmemory/issues/new"));
    assert.ok(llms.indexOf("**When to use agentmemory**") < llms.indexOf("\n## "), "guidance sits before the first file list");
  });
});

describe("trust pages", () => {
  test("security and privacy pages explain workspace export and deletion", async () => {
    for (const path of ["/security", "/privacy"]) {
      const res = await accept(path, "text/html");
      assert.equal(res.status, 200, path);
      const html = await res.text();
      const main = text(html.slice(html.indexOf("<main"), html.indexOf("</main>")));
      assert.match(main, /\bworkspace_export\b/, path);
      assert.match(main, /\bworkspace_forget\b/, path);
    }
  });

  test("both agent guides name the workspace token", async () => {
    for (const path of ["/llms.txt", "/llms-full.txt"]) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      assert.match(await res.text(), /\bAGENTMEMORY_WORKSPACE_TOKEN\b/, path);
    }
  });

  test("the privacy page describes Google Analytics exactly when the site loads it", async () => {
    const [home, privacy] = await Promise.all(["/", "/privacy"].map((path) => accept(path, "text/html").then((r) => r.text())));
    const tag = 'src="https://www.googletagmanager.com/';
    const loaded = home.includes(tag);
    assert.equal(privacy.includes(tag), loaded, "every page shares the root layout");
    const main = text(privacy.slice(privacy.indexOf("<main"), privacy.indexOf("</main>")));
    assert.equal(/\bGoogle Analytics\b/.test(main), loaded);
    assert.equal(privacy.includes('<h2 id="this-website">'), loaded, "the section is in the page index");
  });

  // Reads public/ so a fork that deletes its copy of the file still passes.
  test("a Search Console verification file is served whatever the Accept header", async () => {
    const names = readdirSync(join(websiteDir, "public")).filter((name) => /^google[0-9a-f]+\.html$/.test(name));
    for (const name of names) {
      for (const value of ["*/*", "text/html", "application/json", "text/markdown"]) {
        const res = await accept(`/${name}`, value);
        assert.equal(res.status, 200, `${name} ${value}`);
        assert.equal((await res.text()).trim(), `google-site-verification: ${name}`, `${name} ${value}`);
      }
    }
  });

  for (const path of ["/about", "/contact"]) {
    test(`${path} has substantial content and links to the official channels`, async () => {
      const html = await accept(path, "text/html").then((r) => r.text());
      const main = text(html.slice(html.indexOf("<main"), html.indexOf("</main>")));
      assert.ok(main.length >= 500, `${path} has ${main.length} characters`);
      assert.ok(html.includes("https://github.com/rohitg00/agentmemory"));
      assert.ok(!/@gmail\.com|tel:|mailto:/.test(html));
    });
  }

  test("contact page names GitHub issues and SECURITY.md", async () => {
    const html = await accept("/contact", "text/html").then((r) => r.text());
    assert.ok(html.includes('href="https://github.com/rohitg00/agentmemory/issues/new"'));
    assert.ok(html.includes('href="https://github.com/rohitg00/agentmemory/blob/main/SECURITY.md"'));
  });

  test("the shared footer identifies official channels and links to About and Contact once each", async () => {
    for (const path of ["/", "/benchmarks", "/security"]) {
      const html = await accept(path, "text/html").then((r) => r.text());
      const footer = html.slice(html.lastIndexOf("<footer"), html.lastIndexOf("</footer>"));
      assert.equal(footer.match(/id="official-channels"/g)?.length, 1);
      assert.match(text(footer), /agent-memory\.dev is the only official AgentMemory website/);
      assert.match(text(footer), /no account on X\./);
      assert.doesNotMatch(footer, /linkedin/i);
      assert.equal(footer.match(/href="\/about"/g)?.length, 1);
      assert.equal(footer.match(/href="\/contact"/g)?.length, 1);
    }
  });
});

describe("social preview cards", () => {
  test("every page has its own 1200x630 og:image and twitter:image on the www origin", async () => {
    const seen = new Set();
    for (const path of pageRoutes()) {
      const html = await accept(path, "text/html").then((r) => r.text());
      const image = metaContent(html, "property", "og:image");
      const twitter = metaContent(html, "name", "twitter:image");
      assert.ok(image?.startsWith(`${SITE}/`), `${path} og:image ${image}`);
      if (path === "/") assert.ok(twitter?.startsWith(`${SITE}/twitter-image`), `/ twitter:image ${twitter}`);
      else assert.equal(twitter, image, `${path} twitter:image`);
      assert.equal(metaContent(html, "property", "og:image:width"), "1200", path);
      assert.equal(metaContent(html, "property", "og:image:height"), "630", path);
      assert.equal(metaContent(html, "name", "twitter:card"), "summary_large_image", path);
      seen.add(image);
      await assertCard(image.slice(SITE.length));
      if (twitter !== image) await assertCard(twitter.slice(SITE.length));
    }
    assert.equal(seen.size, pageRoutes().length, "each page has a distinct card");
  });

  test("/og/docs renders long, empty and special-character input as a cacheable card", async () => {
    const long = "word ".repeat(200);
    const cases = [
      "/og/docs",
      `/og/docs?section=Start%20here&title=Quickstart&description=${encodeURIComponent("Connect a coding agent.")}`,
      `/og/docs?section=${encodeURIComponent(long)}&title=${encodeURIComponent(long)}&description=${encodeURIComponent(long)}`,
      `/og/docs?title=${encodeURIComponent('<script>alert(1)</script> & "q" \u202e\u2028 日本語')}`,
      `/og?eyebrow=x&title=${encodeURIComponent(long)}`,
    ];
    for (const path of cases) {
      const res = await assertCard(path);
      assert.match(res.headers.get("cache-control") ?? "", /public, max-age=\d+/, path);
    }
  });

  test("card routes answer image requests even when the client prefers JSON, and reject writes", async () => {
    const res = await accept("/og/docs?title=x", "application/json");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal((await get("/og", { method: "POST" })).status, 405);
  });
});

describe("research", () => {
  const posts = () => researchPosts().sort((a, b) => b.date.localeCompare(a.date));

  test("/research lists every post newest first with categories, author and date", async () => {
    const html = await accept("/research", "text/html").then((r) => r.text());
    const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    const titles = [...main.matchAll(/<h2[^>]*><a href="\/research\/([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual([...titles].sort(), posts().map((p) => p.slug).sort());
    const dates = titles.map((slug) => posts().find((p) => p.slug === slug).date);
    assert.deepEqual(dates, [...dates].sort().reverse(), "newest first");
    assert.ok(main.includes('href="/research/feed.xml"'), "RSS link");
    assert.ok(main.includes('href="/research/author/rohit-ghumare"'));
    assert.ok(main.includes("<hr"));
    assert.ok(!main.includes('aria-label="Pagination"'), "pagination is hidden with one page");
    const blog = jsonLd(html).find((d) => d["@type"] === "Blog");
    assert.equal(blog.blogPost.length, posts().length);
  });

  test("an out-of-range page is a 404", async () => {
    for (const q of ["?page=2", "?page=0", "?page=x"]) assert.equal((await accept(`/research${q}`, "text/html")).status, 404, q);
    for (const q of ["?page=2", "?page=0", "?page=x"]) assert.equal((await accept(`/research${q}`, "text/markdown")).status, 404, `markdown ${q}`);
    assert.equal((await accept("/research?page=1", "text/markdown")).status, 200);
  });

  test("every post has BlogPosting JSON-LD, a byline, a table of contents and a BibTeX citation", async () => {
    for (const post of posts()) {
      const html = await accept(`/research/${post.slug}`, "text/html").then((r) => r.text());
      const ld = jsonLd(html).find((d) => d["@type"] === "BlogPosting");
      assert.equal(ld.headline, post.title, post.slug);
      assert.equal(ld.datePublished, post.date, post.slug);
      assert.equal(ld.author.name, "Rohit Ghumare");
      assert.equal(ld.author.url, "https://github.com/rohitg00");
      assert.equal(ld.url, post.canonical ?? `${SITE}/research/${post.slug}`);
      assert.ok(html.includes('aria-label="On this page"'), `${post.slug} toc`);
      assert.ok(html.includes('aria-label="Breadcrumb"'), `${post.slug} breadcrumb`);
      assert.ok(html.includes(`@article{${post.slug},`), `${post.slug} bibtex`);
      assert.ok(html.includes('id="references"'), `${post.slug} references`);
      for (const id of [...html.matchAll(/<a href="#(ref-\d+)"/g)].map((m) => m[1])) assert.ok(html.includes(`id="${id}"`), `${post.slug} ${id}`);
      const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
      const ids = [...main.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      assert.equal(new Set(ids).size, ids.length, `${post.slug} has duplicate ids: ${ids.filter((id, i) => ids.indexOf(id) !== i)}`);
      const tocStart = html.indexOf('data-toc=""');
      const toc = html.slice(tocStart, html.indexOf("</nav>", tocStart));
      for (const href of [...toc.matchAll(/href="#([^"]+)"/g)].map((m) => m[1])) assert.ok(ids.includes(href), `${post.slug} toc target ${href}`);
    }
  });

  test("the LoCoMo article reconstructs all three rankings from five-system overlap counts", async () => {
    const path = "/research/locomo-retrieval";
    const [html, md, report, comparison] = await Promise.all([
      accept(path, "text/html").then((res) => res.text()),
      accept(path, "text/markdown").then((res) => res.text()),
      accept("/locomo-overlap-2026-12-12.json", "application/json").then((res) => res.json()),
      get("/comparison-runs.json").then((res) => res.json()),
    ]);
    const { locomo } = comparison.datasets;
    assert.equal(report.scoresSha256, locomo.scoresSha256);
    const methods = { AgentMemory: "hybrid", Mem0: "mem0", LangGraph: "langgraph", Supermemory: "supermemory", Hindsight: "hindsight" };
    assert.deepEqual(report.systems, Object.keys(methods));
    assert.equal(report.questions, locomo.views[0].n);
    assert.match(html, /<input(?=[^>]*type="radio")(?=[^>]*checked="")(?=[^>]*value="1,200 tokens")/);
    for (const cutoff of ["long", "short", "five"]) {
      const total = (rows) => rows.reduce((sum, row) => sum + row[cutoff], 0);
      assert.equal(total(report.patterns), report.questions);
      for (const [name, key] of Object.entries(methods)) {
        const rows = report.patterns.filter((row) => row.covered.includes(name));
        const score = locomo.views[0].original[cutoff][key];
        assert.equal(total(rows), score.hits);
        if (key !== "hybrid") assert.equal(total(rows.filter((row) => row.covered.includes("AgentMemory"))), score.hybrid);
        const value = `${score.hits.toLocaleString("en-US")} · ${(100 * score.hits / report.questions).toFixed(2)}%`;
        assert.ok(html.includes(value), name + " " + cutoff);
        assert.ok(md.includes(`| ${name} | ${value} |`));
      }
    }
    const solo = report.patterns.filter((row) => row.covered.length === 1);
    assert.deepEqual(Object.fromEntries(solo.map((row) => [row.covered[0], row.long])),
      { AgentMemory: 42, Mem0: 25, LangGraph: 1, Supermemory: 8, Hindsight: 8 });
  });

  test("charts are captioned and carry their data as text", async () => {
    const html = await accept("/research/beat-grep-first", "text/html").then((r) => r.text());
    assert.ok((html.match(/<figcaption/g) ?? []).length >= 4);
    for (const value of ["19,462 tokens", "1,571 tokens", "84.7% (398/470)", "72.1% (339/470)", "18/30"]) assert.ok(html.includes(value), value);
    const wiki = await accept("/research/llm-wiki-v2", "text/html").then((r) => r.text());
    for (const value of ["90%", "73%", "53%", "28%"]) assert.ok(wiki.includes(value), value);
  });

  test("the LLM Wiki v2 post points search engines at the original essay", async () => {
    const html = await accept("/research/llm-wiki-v2", "text/html").then((r) => r.text());
    assert.ok(html.includes('<link rel="canonical" href="https://rohitghumare.com/blog/llm-wiki-v2/"/>'));
    assert.ok(html.includes('href="https://gist.github.com/rohitg00/2067ab416f7bbe447c1977edaaa681e2"'));
    const ld = jsonLd(html).find((d) => d["@type"] === "BlogPosting");
    assert.ok(ld.isBasedOn.includes("https://rohitghumare.com/blog/llm-wiki-v2/"));
  });

  test("article summaries, sources and canonical links agree across HTML, Markdown and JSON", async () => {
    const response = await get("/research.json");
    assert.match(response.headers.get("content-type"), /^application\/json/);
    const { articles } = await response.json();
    const byUrl = new Map(articles.map(article => [article.url, article]));
    assert.equal(byUrl.size, posts().length);
    for (const post of posts()) {
      const path = "/research/" + post.slug;
      const article = byUrl.get(SITE + path);
      assert.equal(article.title, post.title);
      assert.equal(article.date, post.date);
      assert.equal(article.canonical, post.canonical ?? article.url);
      assert.equal(article.markdown, article.url + ".md");
      assert.ok(byUrl.has(article.next) && article.next !== article.url);
      const [page, download, negotiated] = await Promise.all([
        get(path), get(path + ".md"), accept(path, "text/markdown"),
      ]);
      const html = await page.text();
      assert.ok(html.includes(`type="text/markdown" href="${article.markdown}"`));
      assert.ok(html.includes(`type="application/rss+xml" href="${SITE}/research/feed.xml"`));
      assert.ok(html.includes('aria-label="Copy for agent"'));
      const ld = jsonLd(html).find(item => item["@type"] === "BlogPosting");
      assert.equal(ld.encoding.contentUrl, article.markdown);
      assert.ok(ld.citation.includes(article.source.href));
      const md = await download.text();
      assert.equal(md, await negotiated.text());
      assert.match(download.headers.get("content-type"), /^text\/markdown/);
      assert.equal(download.headers.get("link"), `<${post.canonical ?? path}>; rel="canonical"`);
      assert.doesNotMatch(md, /\]\(\//, "no origin-relative links in exported Markdown");
      assert.match(md, /^# /);
      for (const value of [article.action, article.summary, article.limit, article.source.href, article.next]) {
        assert.ok(value && md.includes(value), `${post.slug} lacks ${value}`);
      }
    }
  });

  test("each section is directly addressable with its scope, source links and HTML anchor", async () => {
    const { articles } = await get("/research.json").then(r => r.json());
    for (const article of articles) {
      const html = await get(new URL(article.url).pathname).then(r => r.text());
      const parts = new Map();
      for (const section of article.sections) {
        const url = new URL(section.markdown);
        const id = url.searchParams.get("section");
        assert.equal(section.url, article.url + "#" + id);
        assert.ok(html.includes(`id="${id}"`));
        const response = await get(url.pathname + url.search);
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.ok(body.includes(section.url) && body.includes(section.title) && body.includes(article.limit));
        assert.ok(body.includes(article.markdown));
        assert.doesNotMatch(body, /^## Contents$/m);
        assert.doesNotMatch(body, /\]\(\//);
        parts.set(id, body);
      }
      if (article.url.endsWith("/retrying-agent-jobs")) {
        const section = parts.get("what-made-the-retry-safe");
        assert.match(section, /workspace-recovery\.ts/);
        assert.match(section, /workspace-jobs\.ts/);
        assert.doesNotMatch(section, /Change the instructions mid-job/);
        assert.match(parts.get("change-the-instructions-mid-job"), /The first worker must stop/);
      }
      if (article.url.endsWith("/llm-wiki-v2")) {
        assert.match(parts.get("how-agentmemory-implements-it"), /### Observations/);
        assert.doesNotMatch(parts.get("how-agentmemory-implements-it-observations"), /### Compression/);
      }
    }
  });

  test("research archives match their filters, with or without Accept headers", async () => {
    for (const path of pageRoutes().filter(p => p === "/research" || /^\/research\/(author|category)\//.test(p))) {
      const [download, negotiated] = await Promise.all([get(path + ".md"), accept(path, "text/markdown")]);
      const body = await download.text();
      assert.equal(body, await negotiated.text());
      assert.equal(download.status, 200);
      for (const p of posts()) {
        const match = path === "/research" || path === "/research/author/" + p.author ||
          p.categories.some(c => path === "/research/category/" + c);
        assert.equal(body.includes(`(${SITE}/research/${p.slug}.md)`), match, p.slug + " in " + path);
      }
      assert.equal((await get(path + ".md?page=1&page=1")).status, 404);
    }
    for (const suffix of ["missing.md", "feed.xml.md", "category/missing.md", "beat-grep-first.md?section=",
      "beat-grep-first.md?section=x", "beat-grep-first.md?section=limits&section=limits"]) {
      const res = await get("/research/" + suffix);
      assert.equal(res.status, 404, suffix);
      assert.match(res.headers.get("content-type"), /^text\/markdown/);
      assert.match(res.headers.get("cache-control"), /no-store/);
    }
    for (const path of ["/llms.txt", "/llms-full.txt"]) {
      const body = await get(path).then(r => r.text());
      assert.ok(body.includes(SITE + "/research.json"));
      for (const post of posts()) assert.ok(body.includes(SITE + "/research/" + post.slug + ".md"));
    }
  });

  test("the RSS feed lists every post", async () => {
    const res = await get("/research/feed.xml");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^application\/rss\+xml/);
    const xml = await res.text();
    for (const post of posts()) assert.ok(xml.includes(`<link>${SITE}/research/${post.slug}</link>`), post.slug);
  });

  test("header and footer link to /research once each", async () => {
    const html = await accept("/", "text/html").then((r) => r.text());
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    const footer = html.slice(html.lastIndexOf("<footer"));
    assert.equal(header.match(/href="\/research"/g)?.length, 1);
    assert.equal(footer.match(/href="\/research"/g)?.length, 1);
  });
});
