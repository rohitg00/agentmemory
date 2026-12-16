import type { ReactElement, ReactNode } from "react";
import { GuideArt, type Illustration } from "./GuideArt";
import s from "./GuideHeader.module.css";

export function GuideHeader({
  eyebrow,
  title,
  lede,
  children,
  illustration = "stack",
}: {
  eyebrow: string;
  title: string;
  lede: ReactNode;
  children?: ReactNode;
  illustration?: Illustration | ReactElement;
}) {
  return (
    <header className="wrap">
      <div className={s.head}>
        <div>
          <span className="eyebrow">{eyebrow}</span>
          <h1>{title}</h1>
          <p>{lede}</p>
          {children && <div className={s.actions}>{children}</div>}
        </div>
        <div className={s.art}>
          {typeof illustration === "string" ? <GuideArt illustration={illustration} /> : illustration}
        </div>
      </div>
    </header>
  );
}
