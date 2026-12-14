import type { Fact } from "@/lib/compare";
import s from "./vs.module.css";

export function FactLink({ fact, label }: { fact: Fact; label: string }) {
  const external = fact.src.startsWith("https://");
  return (
    <a className={s.source} href={fact.src} target={external ? "_blank" : undefined} rel="noreferrer">
      {fact.value}&nbsp;<span aria-hidden="true">{external ? "↗" : "→"}</span>
      <span className="sr-only"> Source for {label}</span>
    </a>
  );
}
