type Counts = { correct: number; questions: number };
type Breakdown = Record<string, Counts>;
type Study = {
  n: number;
  budgets: { tokens: number; after: number }[];
  localReaders: { name: string; compact: { tokens: number; correct: number }[] }[];
};

const labels: Record<string, string> = {
  "single-session-user": "User details",
  "single-session-assistant": "Assistant replies",
  "single-session-preference": "Preferences",
  "knowledge-update": "Fact updates",
  "multi-session": "Across sessions",
  "temporal-reasoning": "Time reasoning",
  "single-hop": "Single hop",
  "multi-hop": "Multiple hops",
  "open-domain": "Open domain",
  temporal: "Time reasoning",
};

const panelWidth = 448;
const barWidth = 112;
const formatCount = (n: number) => n.toLocaleString("en-US");
const percent = (n: number) => `${(100 * n).toFixed(1)}%`;
const round = (n: number) => Math.round(100 * n) / 100;

function fraction(hits: number, total: number): number {
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(hits) || hits < 0 || hits > total) {
    throw new Error(`Invalid chart count: ${hits}/${total}`);
  }
  return hits / total;
}

function text(x: number, y: number, value: string, style = "", anchor = "start") {
  return `<text x="${x}" y="${round(y)}" class="${style}" text-anchor="${anchor}">${value}</text>`;
}

function chart(w: number, h: number, title: string, description: string, body: string[]) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="title desc">
<title id="title">${title}</title>
<desc id="desc">${description}</desc>
<style>
  text{font-family:Geist,-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;font-size:16px;font-variant-numeric:tabular-nums;fill:#20211e}
  .heading{font-size:23px;font-weight:700}.total{font-size:35px;font-weight:700}.value{font-weight:650}
  .muted,.key{fill:#555850}.key{font-size:14px;letter-spacing:1px;font-weight:600}
  .paper{fill:#f7f6f1}.rule{stroke:#cfcec5}.track{fill:#e3e2da}
  .orange{color:#b94507}.teal{color:#08766a}.orange,.teal{fill:currentColor}
  .series{fill:none;stroke:currentColor;stroke-width:3;stroke-linejoin:round}
  .point{paint-order:stroke;stroke:#f7f6f1;stroke-width:6px;stroke-linejoin:round}
  @media(prefers-color-scheme:dark){
    text{fill:#f7f6f1}.paper{fill:#181917}.muted,.key{fill:#c4c6bb}.rule{stroke:#41443d}.track{fill:#373933}
    .orange{color:#ff934c}.teal{color:#63d6c3}.point{stroke:#181917}
  }
</style>
<rect width="${w}" height="${h}" rx="18" class="paper"/>
${body.join("\n")}
</svg>\n`;
}

function answerPanel(name: string, tone: string, groups: Breakdown, correct: number, questions: number) {
  const rows = Object.entries(groups).map(([key, item]) => {
    if (!labels[key]) throw new Error(`Unknown ${name} question type: ${key}`);
    return { ...item, label: labels[key], rate: fraction(item.correct, item.questions) };
  }).sort((a, b) => b.rate - a.rate);
  if (rows.reduce((n, r) => n + r.questions, 0) !== questions || rows.reduce((n, r) => n + r.correct, 0) !== correct) {
    throw new Error(`${name} category counts do not match the graded total`);
  }
  const total = percent(fraction(correct, questions));
  const detail = `${formatCount(correct)} of ${formatCount(questions)} correct`;
  return {
    description: `${name}: ${detail} (${total}). ` + rows.map(r => `${r.label}: ${r.correct}/${r.questions}.`).join(" "),
    height: 128 + rows.length * 36,
    draw(x: number, y: number, height: number) {
      const body = [
        `<g transform="translate(${x} ${y})">`,
        text(22, 38, name, "heading"), text(22, 64, detail, "muted"),
        text(426, 55, total, `total ${tone}`, "end"),
        `<path d="M22 83H426" class="rule"/>`,
        text(22, 108, "QUESTION TYPE", "key"), text(164, 108, "ACCURACY", "key"), text(426, 108, "CORRECT", "key", "end"),
      ];
      rows.forEach(({ label, correct, questions, rate }, i) => {
        const baseline = round(119 + (i + 0.5) * (height - 133) / rows.length);
        body.push(text(22, baseline, label),
          `<rect x="164" y="${round(baseline - 11)}" width="${barWidth}" height="11" rx="3" class="track"/>`,
          `<rect x="164" y="${round(baseline - 11)}" width="${round(barWidth * rate)}" height="11" rx="3" class="${tone}"/>`,
          text(352, baseline, percent(rate), "value", "end"), text(426, baseline, `${correct}/${questions}`, "muted", "end"));
      });
      return body.join("\n") + "\n</g>";
    },
  };
}

function evidenceChart({ n, budgets, localReaders }: Study, mobile: boolean) {
  const reader = localReaders.find(r => r.name === "Qwen3 1.7B");
  if (!reader) throw new Error("Missing Qwen3 1.7B reader in the HotpotQA study");
  const w = mobile ? panelWidth : panelWidth * 2;
  const top = mobile ? 132 : 96;
  const bottom = top + 162;
  const y = (count: number) => round(bottom - fraction(count, n) * (bottom - top));
  const limits = [128, 200, 400];
  const start = 78, end = w - 50;
  const points = limits.map(tokens => {
    const evidence = budgets.find(b => b.tokens === tokens);
    const answer = reader.compact.find(b => b.tokens === tokens);
    if (!evidence || !answer) throw new Error(`Incomplete HotpotQA study at ${tokens} tokens`);
    const x = round(start + (tokens - limits[0]) / (limits[limits.length - 1] - limits[0]) * (end - start));
    return { tokens, x, complete: evidence.after, exact: answer.correct };
  });
  const subtitle = `${formatCount(n)} questions · ${reader.name} · short prompt`;
  const body = [text(22, 38, "HotpotQA", "heading"), text(22, 64, subtitle, "muted")];
  for (let step = 0; step <= 3; step++) {
    const count = Math.round(n * step / 3);
    body.push(`<path d="M58 ${y(count)}H${w - 22}" class="rule"/>`, text(46, y(count) + 5, formatCount(count), "muted", "end"));
  }
  for (const [key, label, tone] of [["complete", "Complete evidence", "orange"], ["exact", "Exact answer", "teal"]] as const) {
    const marker = (x: number, y: number) => key === "complete"
      ? `<circle cx="${x}" cy="${y}" r="5.5" class="${tone}"/>`
      : `<rect x="${x - 5}" y="${round(y - 5)}" width="10" height="10" class="${tone}"/>`;
    const lx = (mobile ? 30 : 482) + (key === "complete" ? 0 : 220);
    const ly = mobile ? 95 : 44;
    body.push(marker(lx, ly), text(lx + 15, ly + 6, label, "value"));
    const line = points.map(p => `${p.x},${y(p[key])}`).join(" ");
    body.push(`<polyline points="${line}" class="${tone} series"/>`);
    for (const p of points) {
      const cy = y(p[key]);
      body.push(marker(p.x, cy), text(p.x, cy + (key === "complete" ? -13 : 26), String(p[key]), `point value ${tone}`, "middle"));
    }
  }
  for (const p of points) body.push(text(p.x, bottom + 26, String(p.tokens), "value", "middle"));
  body.push(text(w / 2, bottom + 53, "Evidence budget (tokens)", "muted", "middle"));
  const description = points.map(p => `${p.tokens} tokens: ${p.complete} with complete evidence, ${p.exact} exact answers.`).join(" ");
  return chart(w, bottom + 73, "HotpotQA: evidence and exact answers", `${subtitle}. ${description}`, body);
}

export function renderReadmeCharts(
  answers: Counts & { byType: Breakdown },
  locomo: { correct: number; questionCount: number; counts: Breakdown },
  study: Study,
): Record<string, string> {
  const left = answerPanel("LongMemEval-S", "orange", answers.byType, answers.correct, answers.questions);
  const right = answerPanel("LoCoMo", "teal", locomo.counts, locomo.correct, locomo.questionCount);
  const title = "Answer accuracy by question type";
  const desc = `${left.description} ${right.description}`;
  const h = Math.max(left.height, right.height);
  return {
    "assets/diagrams/answer-accuracy.svg": chart(panelWidth * 2, h, title, desc, [
      left.draw(0, 0, h), `<path d="M${panelWidth} 22V${h - 22}" class="rule"/>`, right.draw(panelWidth, 0, h),
    ]),
    "assets/diagrams/answer-accuracy-mobile.svg": chart(panelWidth, left.height + right.height, title, desc, [
      left.draw(0, 0, left.height), `<path d="M22 ${left.height}H426" class="rule"/>`, right.draw(0, left.height, right.height),
    ]),
    "assets/diagrams/evidence-budget.svg": evidenceChart(study, false),
    "assets/diagrams/evidence-budget-mobile.svg": evidenceChart(study, true),
  };
}
