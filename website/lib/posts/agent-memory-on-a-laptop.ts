import type { Post } from "../research";
import { REPO_URL } from "../site";

const pr = (n: number) => `${REPO_URL}/pull/${n}`;
const issue = (n: number) => `${REPO_URL}/issues/${n}`;

export const LAPTOP_FIXES: Post = {
  slug: "agent-memory-on-a-laptop",
  title: "Agent memory on a laptop: three fixes in 0.9.35",
  dek: "What three users reported about 0.9.34 on their own machines, why it happened, and what we measured after the fixes in 0.9.35.",
  date: "2026-12-06",
  order: 3,
  categories: ["engineering"],
  author: "rohit-ghumare",
  tags: ["performance", "memory use", "graph index", "reflect", "hooks"],
  body: [
    {
      kind: "p",
      text: "agentmemory runs on the developer's machine, next to the coding agent. When it is slow or heavy, the laptop pays for it. In late November three users sent reports with measurements: a consolidation step that froze the worker, a graph index that filled a 24 GB machine, and a session-end hook that read whole transcripts to keep 50 prompts. All three fixes shipped in 0.9.35[^1].",
    },
    {
      kind: "p",
      text: "Every number below comes from the linked pull request, issue or test. Where a measurement used a synthetic corpus instead of the reporter's data, the post says so.",
    },
    { kind: "h2", text: "Reflect no longer blocks the worker" },
    { kind: "h3", text: "The report" },
    {
      kind: "p",
      text: `@aberenyi runs agentmemory with about 54,500 semantic facts and 1,500 lessons. On that store, \`mem::reflect\` spent 30 to 100 seconds inside \`buildJaccardClusters\` with no await[^2]. The worker missed its heartbeat, the engine dropped it, and every call in flight on that worker failed. Their log showed it happening about five times an hour, and 746 of 787 reflect runs had used the Jaccard fallback instead of graph clusters.`,
    },
    { kind: "h3", text: "Root cause" },
    {
      kind: "p",
      text: "For each seed term, the fallback compared the seed's set of documents with the set of every other term that appears in two or more documents, using string `Set` lookups. A run cost roughly seeds times terms times documents per term. Since #1833 a run keeps scanning seeds until it has 50 clusters, so it scanned hundreds of seeds. The work was synchronous, so the `budgetMs` deadline could not interrupt it.",
    },
    { kind: "h3", text: "The fix" },
    {
      kind: "p",
      text: `PR #1881[^3] indexes documents and terms once by integer id. A term with \`b\` documents can only pass the Jaccard threshold of 0.3 against a seed with \`a\` documents when \`0.3a < b < a/0.3\`, so only terms in that range are counted. Membership is still decided by the same \`intersection / union > 0.3\` test, seeds are taken in the same order, and members are appended in the same order.`,
    },
    {
      kind: "p",
      text: "The algorithm runs as a generator that yields on one shared work budget inside every inner loop. `mem::reflect` drives it and pauses for `setImmediate` every 20 ms, so a single huge lesson, fact or posting list cannot hold the event loop.",
    },
    { kind: "h3", text: "How it was measured" },
    {
      kind: "p",
      text: "The new test file copies the old pairwise algorithm in as a reference. Across 40 seeded corpora and cluster limits of 1, 3, 10 and 50, the new output must be identical, which covers 864 clusters. A 60,000-fact synthetic store must cluster within a 15 s bound, and a 5 ms interval timer must never be held up for a second or more while `mem::reflect` runs. Swapping the old `reflect.ts` back in made both of those tests fail.",
    },
    {
      kind: "bars",
      chart: {
        title: "Clustering 60,000 synthetic facts",
        caption: "Time for the Jaccard fallback on the perf test's 60,000-fact store, old code against PR #1881. The new figure is about 0.4 s; the PR reports 0.3 to 0.4 s across runs.",
        bars: [
          { label: "0.9.34 pairwise scan", value: 88998, display: "88,998 ms", tone: "before" },
          { label: "0.9.35 integer index", value: 400, display: "~400 ms", tone: "after" },
        ],
      },
    },
    {
      kind: "table",
      caption: "Tests from PR #1881, old code and new",
      head: ["Test", "Old reflect.ts", "PR #1881"],
      rows: [
        ["60k facts, 15 s bound", "fails: 88,998 ms", "passes: about 0.4 s"],
        ["Longest event-loop gap during `mem::reflect`, 1 s bound", "fails: 44,041 ms", "passes"],
        ["Same clusters as the reference, 40 corpora", "passes (it is the reference)", "passes"],
      ],
    },
    { kind: "h3", text: "Limits" },
    {
      kind: "list",
      items: [
        "The timings come from a synthetic store with 60,000 facts. We did not rerun them on the reporter's store.",
        "Timings depend on the machine. The PR's full test run happened while the machine's load average was over 120, and six unrelated tests timed out. A later change (#1888) made the yield tests compare the longest gap with the length of the run instead of a fixed time.",
        "Why graph clustering returned nothing in 746 of 787 runs is still open. The fallback is now cheap, but it should not be the normal path.",
      ],
    },
    { kind: "h2", text: "The graph index got smaller" },
    { kind: "h3", text: "The report" },
    {
      kind: "p",
      text: "@jkph99-netizen ran `graph-index migrate` on 0.9.34 for a graph of about 150,000 nodes and 225,000 edges[^4]. The index came to 6.3 GB on disk, and the file-backed state worker, which keeps every scope in memory, reached a footprint of about 23 GB on a 24 GB Mac. It filled RAM and swap within a minute of each restart. @7889545 added data and a list of fixes from Windows.",
    },
    { kind: "h3", text: "Root cause" },
    {
      kind: "p",
      text: "The 0.9.34 layout (schema 3) stored one linked entry per posting. The report has 13.63 million postings in 6.31 GB, about 463 bytes each: a long key, a value with two 64-character links, and a 64-character digest in the record[^5]. Most posting lists are short, so most of those bytes were overhead. A rebuild also never removed the build it replaced, because the file backend cannot list a 100 MB shard scope within its 16 MiB frame limit.",
    },
    { kind: "h3", text: "The fix" },
    {
      kind: "p",
      text: "PR #1855[^5] stored the first 16 records of a posting list inside its root and shortened digests to 22 characters. PR #1884[^6] went further with schema 5: records keep only the projected row and derive their posting digests from it, keys start with a 10-character tag instead of a 36-character build ID, and up to 32 members (4 KiB) are inlined.",
    },
    {
      kind: "p",
      text: "#1884 also upgrades schema 2, 3 and 4 indexes at startup without a command. Before it builds anything, the new job walks the old build's node, edge and history inventory lists from their roots and deletes each record with its postings, one key per step, so an interrupted walk continues where it stopped. The walk never lists an index data scope, and old data goes before new data is written.",
    },
    { kind: "h3", text: "How it was measured" },
    {
      kind: "p",
      text: "Both PRs used a synthetic graph of 1,500 nodes and 2,250 edges with 32 source observations per record, counting key plus JSON value bytes for every index data key. #1884 measured all three layouts on the same data, with a shared pool of 3,000 observations and again with mostly distinct observation IDs.",
    },
    {
      kind: "bars",
      chart: {
        title: "Index data for the same synthetic graph",
        caption: "1,500 nodes, 2,250 edges, 32 observations per record, shared pool of 3,000 observations. From the table in PR #1884.",
        bars: [
          { label: "Schema 3 (0.9.34)", value: 71.7, display: "71.7 MB · 19.1 KB per record", tone: "before" },
          { label: "Schema 4 (#1855)", value: 20.0, display: "20.0 MB · 5.3 KB per record", tone: "mid" },
          { label: "Schema 5 (#1884, 0.9.35)", value: 9.7, display: "9.7 MB · 2.6 KB per record", tone: "after" },
        ],
      },
    },
    {
      kind: "table",
      caption: "Index data by layout, from PR #1884",
      head: ["Layout", "Shared observations", "Mostly distinct observations"],
      rows: [
        ["Schema 3 (0.9.34)", "71.7 MB, 19.1 KB per record", "73.1 MB, 19.5 KB per record"],
        ["Schema 4 (#1855)", "20.0 MB, 5.3 KB per record", "17.7 MB, 4.7 KB per record"],
        ["Schema 5 (#1884)", "9.7 MB, 2.6 KB per record", "11.2 MB, 3.0 KB per record"],
      ],
    },
    {
      kind: "p",
      text: "An upgrade run on the same graph, from a schema 3 index through a restart, went from 71.7 MB of index data to 9.7 MB. The peak during the upgrade was 71.7 MB, the starting size, and no key of the old build was left. #1855's own earlier run on this graph shape measured 77.6 MB for schema 3 and 25.8 MB for schema 4; the chart uses #1884's numbers because they measured all three layouts in one run.",
    },
    { kind: "h3", text: "Limits" },
    {
      kind: "list",
      items: [
        "This is a 1,500-node synthetic graph. We have not reproduced the reporter's 6.3 GB index or 23 GB footprint, so we do not claim a footprint for that store.",
        "The state worker still keeps every scope resident, at about 2.6 times the on-disk size in the report. That multiplier is engine behaviour and needs lazy loading, a paged `list_keys` or a delete-by-prefix in the engine.",
        "A schema 2 or 3 build left empty posting roots that no record points to. After the walk, cleanup lists each of that build's shard scopes once, keys only: 64 listings in the upgrade run. A listing that fails is reported in `graph-index status`.",
        "Graph retrieval is unavailable while the upgrade runs. Keyword search, vector search and capture keep working, and 0.9.34 cannot read schema 5, so a downgrade needs a rebuild.",
      ],
    },
    { kind: "h2", text: "Session end streams the transcript" },
    { kind: "h3", text: "The report" },
    {
      kind: "p",
      text: "@fernandezbaptiste reported, from a Tessl Code Review run, that the session-end backfill read and split the whole transcript before applying its 50-prompt cap[^7]. Their reproduction read 8,439,221 bytes to return 50 prompts whose text sat in the first 3,509 bytes.",
    },
    { kind: "h3", text: "The fix" },
    {
      kind: "p",
      text: "PR #1878[^8] streams the transcript through a byte-level splitter on LF only and closes the stream once it has 50 prompts. It scans only each new chunk, decodes a record once it is complete so a multibyte character split across chunks stays intact, strips a trailing CR, and keeps a final record with no newline. The prompt rules are unchanged.",
    },
    {
      kind: "p",
      text: "An earlier version used `readline`. Devin Review found that on Node 24 it splits at a literal U+2028 or U+2029 inside a JSON string, which `JSON.stringify` leaves unescaped, so the splitter handles LF itself. The PR replaces @DimitriChrysafis's draft #1858, which had the same idea but rescanned the buffered line on every chunk.",
    },
    { kind: "h3", text: "How it was measured" },
    {
      kind: "bars",
      chart: {
        title: "Peak memory reading a 67 MB transcript",
        caption: "Peak RSS of the session-end hook on a 67 MB transcript with 51 prompts and 8,192 assistant records of 8 KB, main before the fix against PR #1878.",
        bars: [
          { label: "Read whole file", value: 319, display: "319 MB", tone: "before" },
          { label: "Stream, stop at 50", value: 63, display: "63 MB", tone: "after" },
        ],
      },
    },
    {
      kind: "p",
      text: "The regression test feeds the hook a FIFO that delivers 50 prompts and never reaches end of file. The old code blocks in `readFileSync` and the test fails; the new code finishes and posts 50 prompts. Other tests cover a record with 150,000 text blocks, literal U+2028 and U+2029, a multibyte character across a chunk boundary, and CRLF files. All 16 tests in the file pass on Node 24.22.1, 22.22.0 and 20.5.0.",
    },
    { kind: "h3", text: "Limits" },
    {
      kind: "list",
      items: [
        "Peak memory is now bounded by the longest single record in the transcript, not by the file. A single huge tool output still has to fit in memory.",
        "The 319 MB and 63 MB figures come from one transcript shape on one machine. 63 MB is roughly a bare Node process.",
      ],
    },
    { kind: "h2", text: "What is still open" },
    {
      kind: "list",
      items: [
        "Graph clustering in reflect returns nothing on stores where it should work (#1865, item 3).",
        "The file state worker holds every scope in memory. agentmemory now writes less, but residency still scales with the whole store.",
        "The per-character posting lists used by partial name search are most of what is left in schema 5. Shrinking them changes search behaviour, so it needs its own decision.",
      ],
    },
  ],
  reproduce: {
    intro: "Each fix ships with the tests that measured it. From a checkout of main:",
    commands: [
      "git clone https://github.com/rohitg00/agentmemory && cd agentmemory",
      "npm install",
      "npx vitest run test/reflect-jaccard-clusters.test.ts",
      "npx vitest run test/graph-index-migration.test.ts test/graph-retrieval-index.test.ts",
      "npx vitest run test/session-end-transcript.test.ts",
    ].join("\n"),
    links: [
      { label: "PR #1881: reflect clustering (fixes #1865)", href: pr(1881) },
      { label: "PR #1855: compact graph index layout", href: pr(1855) },
      { label: "PR #1884: schema 5 and automatic upgrade (fixes #1854)", href: pr(1884) },
      { label: "PR #1878: streaming session-end backfill (fixes #1856)", href: pr(1878) },
    ],
  },
  references: [
    { label: "agentmemory CHANGELOG, 0.9.35", href: `${REPO_URL}/blob/main/CHANGELOG.md` },
    { label: "Issue #1865: mem::reflect blocks the worker event loop, by @aberenyi", href: issue(1865) },
    { label: "PR #1881: stop mem::reflect blocking the worker in buildJaccardClusters", href: pr(1881) },
    { label: "Issue #1854: graph-index migrate index size and 23 GB footprint, by @jkph99-netizen", href: issue(1854) },
    { label: "PR #1855: store the retrieval index in a compact layout", href: pr(1855) },
    { label: "PR #1884: upgrade older graph indexes automatically and shrink the compact layout", href: pr(1884) },
    { label: "Issue #1856: session-end backfill reads the whole transcript, by @fernandezbaptiste", href: issue(1856) },
    { label: "PR #1878: stream the session-end transcript and stop at the prompt cap", href: pr(1878) },
  ],
};
