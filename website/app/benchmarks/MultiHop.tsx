"use client";

import { useState } from "react";
import study from "@/public/multi-hop-evidence.json";
import s from "./MultiHop.module.css";

const { budgets, readers, n, diagnostics200 } = study.primary;

function BudgetPicker({ tokens, onSelect }: { tokens: number; onSelect: (tokens: number) => void }) {
  return (
    <div className={s.budgets} role="group" aria-label="Evidence budget in tokens">
      {budgets.map((item) => (
        <button key={item.tokens} aria-pressed={tokens === item.tokens} onClick={() => onSelect(item.tokens)}>
          {item.tokens}
        </button>
      ))}
    </div>
  );
}

function Coverage({ budget, onSelect, maxInput }: {
  budget: (typeof budgets)[number];
  onSelect: (tokens: number) => void;
  maxInput: number;
}) {
  const { before, after, gained, lost } = budget;
  const groups = [
    { label: "Both versions", count: after - gained, color: "var(--bar)" },
    { label: "Gained", count: gained, color: "var(--ink)" },
    { label: "Lost", count: lost, color: "var(--lost)" },
    { label: "Neither", count: n - after - lost, color: "var(--empty)" },
  ];
  const columns = 45;
  return (
    <div>
      <div className={s.heading}>
        <h2>Evidence coverage</h2>
        <BudgetPicker tokens={budget.tokens} onSelect={onSelect} />
      </div>
      <figure aria-live="polite" aria-atomic="true">
        <figcaption className={s.score}>
          <strong>{Number((after * 100 / n).toFixed(1))}%</strong>
          <span>
            <b>{after} of {n} questions</b> had complete evidence within {budget.tokens} tokens.
            The previous selector covered {before}.
          </span>
        </figcaption>
        <svg viewBox={`0 0 ${columns * 6 - 2} ${Math.ceil(n / columns) * 6 - 2}`} aria-hidden="true">
          {groups.map(({ label, count, color }, i) => {
            const start = groups.slice(0, i).reduce((sum, group) => sum + group.count, 0);
            const path = Array.from({ length: count }, (_, j) => {
              const index = start + j;
              return `M${(index % columns) * 6} ${Math.floor(index / columns) * 6}h4v4h-4z`;
            }).join("");
            return <path key={label} d={path} fill={color} />;
          })}
        </svg>
        <ul className={s.legend}>
          {groups.map(({ label, count, color }) => (
            <li key={label}><i style={{ backgroundColor: color }} />{label} <b>{count}</b></li>
          ))}
        </ul>
      </figure>
      <p className={s.note}>Each square is one question. We counted a hit only if the excerpt included every supporting sentence. Both versions selected from the same five passages.</p>
      <p className={s.capacity}>
        <b>{maxInput + study.primary.localOutputLimit} tokens</b> would fit the longest local prompt at this setting
        ({maxInput} tokens) plus the full {study.primary.localOutputLimit}-token answer allowance.
      </p>
      <div className={s.links}>
        <a href="/research/multi-hop-evidence">Read the study <span aria-hidden="true">→</span></a>
        <a href="/multi-hop-evidence.json" download>Download study JSON <span aria-hidden="true">↓</span></a>
      </div>
    </div>
  );
}

function ReaderTable({ title, count, rows }: {
  title: string;
  count: number;
  rows: { name: string; correct: number; inputTokens: number; usdPerThousand?: number }[];
}) {
  return (
    <table>
      <caption>{title} · {count} questions</caption>
      <thead>
        <tr>
          <th scope="col">Reader</th>
          <th scope="col">Exact</th>
          <th scope="col">Avg. input</th>
          <th scope="col">API / 1k</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.name}>
            <th scope="row">{r.name}</th>
            <td>{r.correct} <span className={s.percent}>({(r.correct * 100 / count).toFixed(1)}%)</span></td>
            <td>{Math.round(r.inputTokens / count)}</td>
            <td>{r.usdPerThousand === undefined ? "Local" : "$" + r.usdPerThousand.toFixed(2)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function MultiHop() {
  const [tokens, setTokens] = useState(study.readerTokens);
  const [compact, setCompact] = useState(true);
  const budget = budgets.find((b) => b.tokens === tokens)!;
  const local = study.primary.localReaders.map((r) => ({
    name: r.name,
    ...r[compact ? "compact" : "standard"].find((b) => b.tokens === tokens)!,
  }));
  const hosted = tokens === study.readerTokens ? readers.map((r) => ({ ...r, correct: r.after })) : [];
  const earlier = study.earlier.readers.map((r) => ({
    name: r.name,
    ...r.budgets.find((b) => b.tokens === tokens)!,
  }));
  return (
    <section id="multi-hop" className={s.study} aria-labelledby="study-title">
      <header>
        <span id="study-title" className="eyebrow">HotpotQA · Multi-hop</span>
        <time dateTime={study.date}>14 Dec 2026</time>
      </header>
      <div className={s.columns}>
        <Coverage budget={budget} onSelect={setTokens} maxInput={Math.max(...local.map((row) => row.maxInputTokens))} />
        <div className={s.answers}>
          <div className={s.heading}>
            <h2>Exact answers</h2>
            <span className={s.tokenLabel}>{tokens} evidence tokens</span>
            <BudgetPicker tokens={tokens} onSelect={setTokens} />
          </div>
          <label className={s.option}>
            <input type="checkbox" checked={compact} onChange={(e) => setCompact(e.target.checked)} />
            Use short instructions for local models
          </label>
          <div aria-live="polite">
            <ReaderTable title="Revised selector" count={n} rows={[...local, ...hosted]} />
            {hosted.length === 0 && <p>GPT-6.3 Astra and Claude Fable 5.2 ran at 200 tokens only.</p>}
            <ReaderTable title="Earlier sample" count={study.earlier.n} rows={earlier} />
          </div>
          <details className={s.details}>
            <summary>Does a two-token prefix help?</summary>
            <p>
              On {study.localFollowUp.n} new questions, we compared the full and short instructions.
              Then we kept the short instruction and added <code>{study.localFollowUp.assistantPrefix}</code> at
              the start of the assistant’s reply. We scored only the words the model generated.
            </p>
            <table aria-live="polite">
              <caption>Exact answers out of {study.localFollowUp.n} · {tokens} evidence tokens</caption>
              <thead>
                <tr>
                  <th scope="col">Reader</th>
                  <th scope="col">Full</th>
                  <th scope="col">Short</th>
                  <th scope="col">Short + prefix</th>
                </tr>
              </thead>
              <tbody>
                {study.localFollowUp.results.filter((r) => r.tokens === tokens).map((r) => (
                  <tr key={r.name}>
                    <th scope="row">{r.name}</th>
                    <td>{r.standard.correct}</td>
                    <td>{r.compact.correct}</td>
                    <td>{r.prefill.correct}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </div>
      </div>
      <p className={s.note}>
        The earlier run used different questions and instructions. Avg. input counts the full prompt in each model’s tokens. API estimates use recorded input and output lengths per 1,000 questions.
        Local runs had no API fee. Hardware and retrieval costs are excluded.
      </p>
      <details className={s.details}>
        <summary>How we measured accuracy and cost</summary>
        <p>We tested the opt-in passage evaluator. Default search is unchanged. We measured evidence with the Qwen3 0.6B tokenizer. The main study counted headings and separators. The earlier sample used plain excerpts without headings. The question and instructions cost extra.</p>
        <p>Qwen3 ran locally with thinking disabled. Switch off short instructions to use the same instructions as the flagship models. We tested the shorter prompt after observing errors with the full instructions.</p>
        <blockquote>{study.primary.shortInstruction}</blockquote>
        <p>At 200 tokens, GPT went from {readers[0].before} to {readers[0].after} exact answers and Claude from {readers[1].before} to {readers[1].after}. Both 95% confidence intervals for the change include zero. Both models missed {diagnostics200.bothWrongWithSupport} questions despite complete evidence.</p>
        <p>Compare budgets within each sample. The earlier run used a different selector. Incomplete answers counted as misses. Claude Haiku hit its output limit on {earlier[1].incomplete} questions at {tokens} tokens.</p>
        <p>{study.costBasis}</p>
      </details>
    </section>
  );
}
