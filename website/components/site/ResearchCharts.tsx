import type { ReactNode } from "react";
import { scatterPercent, type BarChart, type Diagram, type DiagramPanel, type ScatterChart } from "@/lib/research";
import s from "./ResearchBlog.module.css";

export function Figure({ caption, children }: { caption: ReactNode; children: ReactNode }) {
  return (
    <figure className={s.figure}>
      <div className={s.figureBody}>{children}</div>
      <figcaption className={s.caption}>{caption}</figcaption>
    </figure>
  );
}

export function BarRows({ chart }: { chart: BarChart }) {
  const max = chart.max ?? Math.max(...chart.bars.map((b) => b.value));
  return (
    <>
      <p className={s.chartTitle}>{chart.title}</p>
      <ul className={s.bars}>
        {chart.bars.map((bar) => {
          const width = Math.max((bar.value / max) * 100, 0.8);
          return (
            <li key={bar.label} className={s.barRow}>
              <span className={s.barLabel}>{bar.label}</span>
              <svg className={s.barTrack} viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true" focusable="false">
                <rect className={s.track} x="0" y="0" width="100" height="12" />
                <rect className={s[bar.tone]} x="0" y="0" width={width} height="12" />
              </svg>
              <span className={s.barValue}>{bar.display}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

const W = 640;
const H = 380;
const PAD = { left: 64, right: 24, top: 20, bottom: 64 };

export function Scatter({ chart, id }: { chart: ScatterChart; id: string }) {
  const [xMin, xMax] = [chart.xTicks[0], chart.xTicks[chart.xTicks.length - 1]];
  const [yMin, yMax] = [chart.yTicks[0], chart.yTicks[chart.yTicks.length - 1]];
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const x = (v: number) => PAD.left + ((Math.log(v) - Math.log(xMin)) / (Math.log(xMax) - Math.log(xMin))) * plotW;
  const y = (v: number) => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;
  const desc = chart.points.map((p) => `${p.label}: ${scatterPercent(p.accuracy)} at $${p.cost.toFixed(2)}`).join("; ");
  return (
    <>
      <p className={s.chartTitle} id={`${id}-title`}>
        {chart.title}
      </p>
      <div className={s.scatterWrap}>
        <svg className={s.scatter} viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={`${id}-title ${id}-desc`}>
          <desc id={`${id}-desc`}>{desc}</desc>
          {chart.yTicks.map((t) => (
            <g key={`y${t}`}>
              <line className={s.grid} x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
              <text className={s.tick} x={PAD.left - 10} y={y(t)} textAnchor="end" dominantBaseline="middle">
                {t}%
              </text>
            </g>
          ))}
          {chart.xTicks.map((t) => (
            <g key={`x${t}`}>
              <line className={s.grid} x1={x(t)} x2={x(t)} y1={PAD.top} y2={H - PAD.bottom} />
              <text className={s.tick} x={x(t)} y={H - PAD.bottom + 22} textAnchor="middle">
                ${t}
              </text>
            </g>
          ))}
          <text className={s.axis} x={PAD.left + plotW / 2} y={H - 14} textAnchor="middle">
            {chart.xLabel}
          </text>
          <text className={s.axis} transform={`translate(18 ${PAD.top + plotH / 2}) rotate(-90)`} textAnchor="middle">
            {chart.yLabel}
          </text>
          {chart.points.map((p) => {
            const px = x(p.cost);
            const py = y(p.accuracy);
            const left = px > W - PAD.right - 140;
            const [labelY, valueY] = p.place === "below" ? [py + 24, py + 42] : [py - 10, py + 8];
            return (
              <g key={p.label}>
                <circle className={s.point} cx={px} cy={py} r="6" />
                <text className={s.pointLabel} x={left ? px - 12 : px + 12} y={labelY} textAnchor={left ? "end" : "start"}>
                  {p.label}
                </text>
                <text className={s.pointValue} x={left ? px - 12 : px + 12} y={valueY} textAnchor={left ? "end" : "start"}>
                  {scatterPercent(p.accuracy)} · ${p.cost.toFixed(2)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <p className={s.sources}>
        Sources:{" "}
        {chart.sources.map((src, i) => (
          <span key={src.href}>
            {i > 0 && " · "}
            <a href={src.href} target="_blank" rel="noreferrer">
              {src.label}
            </a>
          </span>
        ))}
      </p>
    </>
  );
}

const DW = 320;
const DH = 168;
const BOX_H = 36;
const GAP = 16;

function Box({ x, y, w, text, className }: { x: number; y: number; w: number; text: string; className: string }) {
  return (
    <g>
      <rect className={className} x={x + 0.5} y={y + 0.5} width={w - 1} height={BOX_H} rx="6" />
      <text className={s.boxText} x={x + w / 2} y={y + BOX_H / 2 + 1} textAnchor="middle" dominantBaseline="middle">
        {text}
      </text>
    </g>
  );
}

function PanelFlow({ panel }: { panel: DiagramPanel }) {
  const shared = panel.stores.length === 1;
  const slot = (count: number) => (DW - GAP * (count - 1)) / count;
  const agentW = slot(panel.agents.length);
  const storeW = slot(panel.stores.length);
  const storeY = DH - BOX_H - 1;
  const label = `${panel.title}: ${panel.agents.join(", ")} connect to ${panel.stores.join(", ")}.`;
  return (
    <div className={s.panel}>
      <p className={s.panelTitle}>{panel.title}</p>
      <svg className={s.diagramSvg} viewBox={`0 0 ${DW} ${DH}`} role="img" aria-label={label}>
        {panel.agents.map((_, i) => {
          const from = i * (agentW + GAP) + agentW / 2;
          const to = shared ? DW / 2 + (i - (panel.agents.length - 1) / 2) * 40 : i * (storeW + GAP) + storeW / 2;
          return <line key={`l${i}`} className={shared ? s.linkShared : s.link} x1={from} y1={BOX_H + 1} x2={to} y2={storeY} />;
        })}
        {panel.agents.map((agent, i) => (
          <Box key={`a${i}`} x={i * (agentW + GAP)} y={0} w={agentW} text={agent} className={s.agentBox} />
        ))}
        {panel.stores.map((store, i) => (
          <Box key={`s${i}`} x={i * (storeW + GAP)} y={storeY} w={storeW} text={store} className={shared ? s.storeShared : s.storeLocked} />
        ))}
      </svg>
      <p className={s.panelNote}>{panel.note}</p>
    </div>
  );
}

export function StoreDiagram({ diagram }: { diagram: Diagram }) {
  return (
    <>
      <p className={s.chartTitle}>{diagram.title}</p>
      <div className={s.diagram}>
        {diagram.panels.map((panel) => (
          <PanelFlow key={panel.title} panel={panel} />
        ))}
      </div>
    </>
  );
}
