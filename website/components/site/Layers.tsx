import { DitherFigure } from "./DitherFigure";
import type { DitherShape } from "./DitherFigure";
import s from "./Layers.module.css";

const LAYERS: { n: string; shape: DitherShape; title: string; body: string; tag: string }[] = [
  {
    n: "01",
    shape: "stack",
    title: "Observations",
    body: "Capture hooks record prompts, tool calls and a limited amount of each result.",
    tag: "with capture enabled",
  },
  {
    n: "02",
    shape: "block",
    title: "Memories and lessons",
    body: "Save a project decision directly, or use a model to summarize related observations with links to their sources.",
    tag: "model optional",
  },
  {
    n: "03",
    shape: "graph",
    title: "Knowledge graph",
    body: "Entities and the links between them, for questions that span many sessions.",
    tag: "optional",
  },
];

export function Layers() {
  return (
    <section className={s.band} aria-labelledby="layers-title">
      <div className="wrap">
        <div className={s.head}>
          <span className={`mono ${s.eyebrow}`}>What it keeps</span>
          <h2 className="section-title" id="layers-title">What carries over to the next session?</h2>
        </div>
        <ol className={s.grid}>
          {LAYERS.map((layer) => (
            <li key={layer.n} className={s.cell}>
              <DitherFigure shape={layer.shape} className={s.figure} />
              <div className={s.text}>
                <span className={`mono ${s.num}`}>{layer.n}</span>
                <h3>{layer.title}</h3>
                <p>{layer.body}</p>
                <span className={`mono ${s.tag}`}>{layer.tag}</span>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
