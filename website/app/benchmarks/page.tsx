import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { Footer } from "@/components/site/Footer";
import { Prose } from "@/components/site/Doc";
import { QuestionDots } from "@/components/site/BenchFigures";
import { Summit } from "./Summit";
import { Scorecard } from "./Scorecard";
import { ScoreComparison } from "./ScoreComparison";
import { answerAnchor } from "@/lib/benchmark-scores";
import answers from "@/public/longmemeval-answers.json";
import { firsts, questions, total } from "@/lib/retrieval";
import { CopyButton } from "@/components/site/client";
import { REPO_URL, src } from "@/lib/site";
import { ADAPTERS, ADAPTER_LABELS, EVALUATION, REPRODUCE, percent } from "@/lib/bench";
import { pageMetadata } from "@/lib/seo";
import runs from "@/public/benchmark-runs.json";
import { Retrieval, RetrievalDataset } from "@/components/site/Retrieval";
import { RetrievalReport } from "./RetrievalReport";
import { MultiHop } from "./MultiHop";
import { Explorer } from "./Explorer";
import { SearchExample } from "./SearchExample";
import s from "./page.module.css";

export const metadata: Metadata = pageMetadata({
  path: "/benchmarks",
  title: "AI agent memory benchmarks | HotpotQA, LoCoMo and LongMemEval-S",
  description: "Compare evidence retrieval on HotpotQA, LoCoMo and LongMemEval-S. Inspect search latency, CPU time, memory use and answer accuracy in separate tests.",
});

const guide = REPO_URL + "/blob/b1bf403b4a255fe4e617e3639e28fa17106edd61/eval/README.md";

const atm = runs.suites.find(suite => suite.id === "atmbench")!;
const calendar = atm.rows.find(row => row.label === "Calendar")!;

export default function BenchmarksPage() {
  return (
    <>
      <Nav />
      <main className={"wrap " + s.page}>
        <header className={s.hero}>
          <div>
            <span className="eyebrow">AgentMemory benchmarks</span>
            <h1><span>First in {firsts} of {total}</span><br /> local retrieval tests.</h1>
            <p>We compared AgentMemory with five other tools on {questions} HotpotQA and LoCoMo questions. A hit requires every supporting source.</p>
            <div className={s.heroLinks}>
              <a className={s.analysis} href="#local-scores">Compare tools <span aria-hidden="true">↓</span></a>
              <a className={s.analysis} href={"#" + answerAnchor}><span>LongMemEval-S <i>·</i> <b>{(100 * answers.accuracy).toFixed(1)}% accuracy <span aria-hidden="true">↓</span></b></span></a>
            </div>
          </div>
          <Summit />
        </header>
        <Scorecard />
        <nav aria-label="Benchmark sections" className={s.contents}>
          <a href="#retrieval"><span aria-hidden="true">↓</span>Local tools</a>
          <a href="#retrieval-report"><span aria-hidden="true">↓</span>Compare builds</a>
          <a href="#longmemeval-s"><span aria-hidden="true">↓</span>LongMemEval-S</a>
          <a href="#longmemeval-v2"><span aria-hidden="true">↓</span>LongMemEval-V2</a>
          <a href="#reader-evidence"><span aria-hidden="true">↓</span>Reader inputs</a>
          <a href="#search-performance"><span aria-hidden="true">↓</span>Search performance</a>
          <a href="#multi-hop"><span aria-hidden="true">↓</span>Answers and cost</a>
          <a href="#suites"><span aria-hidden="true">↓</span>Eight suites</a>
          <a href="#methods"><span aria-hidden="true">↓</span>Reproduce</a>
        </nav>
        <ScoreComparison />
        <Retrieval />
        <RetrievalDataset />
        <RetrievalReport />
        <MultiHop />
        <div id="suites" className={s.toolbar}>
          <span>Local runs <span>·</span> <time dateTime={runs.date}>
            {new Date(runs.date).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" })}
          </time></span>
          <a href="/vs">Compare tools <span aria-hidden="true">→</span></a>
          <a href="/benchmark-runs.json" download>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 2v8m-3-3 3 3 3-3M2 10v3h12v-3"/>
            </svg>
            Download JSON
          </a>
        </div>
        {runs.suites.flatMap((suite) => [suite.id, ...suite.views.map((view) => suite.id + "/" + view.id)])
          .map((id) => <div id={id} key={id} aria-hidden="true" />)}
        <p className={s.scope}>These eight suites test AgentMemory locally. LoCoMo is the only one with a <a href="#retrieval">cross-tool comparison at fixed retrieval budgets</a>. See <a href="#score-comparison">benchmark comparisons</a> for published results.</p>
        <Explorer />
        <SearchExample />
        <section className={s.notes} aria-labelledby="methods">
          <h2 id="methods">Methods and earlier runs</h2>
          <details className={s.disclosure}>
            <summary>How to read and reproduce these results</summary>
            <Prose>
              <p>The explorer shows five retrieval tests, PersonaMem and MemoryAgentBench scores, and prompt sizes for all four BEAM tiers. The <a href="#score-comparison">comparison charts</a> also show graded answers for LoCoMo, LongMemEval-S and completed BEAM tiers. Compare runs with the same dataset, reader, judge and context limit.</p>
              <p>The download contains aggregate results with the source revision for each run. The <a href="/benchmark-grades.json">grading report</a> lists model settings and receipt hashes. Open the method under a chart to inspect the runner at that revision. The <a href={guide}>evaluation guide</a> covers the original eight suites. See the <a href={REPO_URL + "/blob/" + runs.readerEvidence.revision + "/docs/benchmarks/ci.md"}>retrieval checks</a> for Calendar and prompt preparation.</p>
              <p>Start in a clean clone with Node.js and Python 3.8+ installed. These commands run Calendar retrieval on ATM-Bench. The first run downloads the pinned dataset.</p>
              <Command text={"git fetch origin " + calendar.revision + "\ngit switch --detach FETCH_HEAD" + "\nnpm install\nnpm run build\nnpm run eval:atmbench -- --adapter atm-calendar"} />
              <p>Each question contributes equally. Finding two out of three sources gives that question 66.67% recall. Finding the only required source gives it 100%.</p>
            </Prose>
          </details>
          <details className={s.disclosure}>
            <summary>LongMemEval-S and coding sessions · 28 Oct 2026</summary>
            <Prose>
              <p>This earlier run compared in-process BM25 with a token-overlap baseline in the 0.9.31 development build. It built a fresh index per question and used no answer model. The chart excludes 30 unanswerable questions from the 500 attempted.</p>
              <QuestionDots />
              <p>On the small coding-session fixture, the baseline retrieved complete evidence more often. The table shows how often all required sessions appeared in the first five results.</p>
              <div className={s.tableWrap}><table>
                <thead><tr><th>Adapter</th><th>All@5</th><th>Completed</th><th>Failures</th></tr></thead>
                <tbody>{ADAPTERS.map((adapter) => {
                  const r = EVALUATION.coding.byAdapter[adapter];
                  return <tr key={adapter}><td>{ADAPTER_LABELS[adapter]}</td><td>{percent(r.recallAll)}</td><td>{r.completed}/{r.n}</td><td>{r.failed}</td></tr>;
                })}</tbody>
              </table></div>
              <p>The <a href={src.longmemeval}>full report and per-question results</a> include input hashes and the original methodology. Run these commands from the repository root with dependencies installed.</p>
              <Command text={REPRODUCE.download} />
              <p>Expected SHA256 <code>d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442</code></p>
              <Command text={REPRODUCE.retrieval + "\n" + REPRODUCE.coding} />
            </Prose>
          </details>
          <details className={s.disclosure}>
            <summary>Historical experiments and runtime checks</summary>
            <Prose>
              <ul>
                <li>The earlier <a href={REPO_URL + "/blob/main/benchmark/LONGMEMEVAL.md"}>hybrid LongMemEval experiment</a> used a different input pipeline and any-hit scoring.</li>
                <li>The <a href={src.tokens}>token experiment</a> and <a href={src.agentLife}>coding-session benchmark</a> cover specific workloads.</li>
                <li><a href={REPO_URL + "/blob/main/benchmark/capture-costs-budgets.json"}>Capture budgets</a> set machine-dependent regression limits.</li>
                <li>See the <a href={src.evaluation}>live evaluation suites</a>, <a href={src.gate}>release gate</a> and <a href={src.releases}>release notes</a> for runtime behavior.</li>
              </ul>
              <p>For local retrieval across products, see <a href="/vs">LoCoMo and HotpotQA comparisons</a>.</p>
            </Prose>
          </details>
        </section>
      </main>
      <Footer />
    </>
  );
}

function Command({ text }: { text: string }) {
  return (
    <div className={s.command}>
      <CopyButton className={s.copy} label="Copy commands" text={text} />
      <pre><code>{text}</code></pre>
    </div>
  );
}
