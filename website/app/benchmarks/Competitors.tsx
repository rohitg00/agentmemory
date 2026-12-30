import s from "./ScoreComparison.module.css";

export const cutoffLabels = { five: "Top 5", short: "400 tokens", long: "1,200 tokens" };

type Props = { checked: boolean; onChange: (checked: boolean) => void; controls: string };

export function Competitors({ checked, onChange, controls }: Props) {
  return (
    <label className={s.toggle}>
      <input type="checkbox" role="switch" checked={checked} aria-controls={controls}
        onChange={e => onChange(e.target.checked)} />
      <span aria-hidden="true" />
      Show competitors
    </label>
  );
}
