import type { ReactNode } from "react";
import { GuideArt, type Illustration } from "./GuideArt";
import s from "./GuideHeader.module.css";

export function GuideHeader({
  eyebrow,
  title,
  lede,
  children,
  illustration = "stack",
  figure,
}: {
  eyebrow: string;
  title: string;
  lede: ReactNode;
  children?: ReactNode;
  illustration?: Illustration;
  figure?: ReactNode;
}) {
  return (
    <header className="wrap">
      <div className={s.head} data-interactive={figure ? true : undefined}>
        <div className={s.intro}>
          <span className="eyebrow">{eyebrow}</span>
          <h1>{title}</h1>
          <p>{lede}</p>
          {children && <div className={s.actions}>{children}</div>}
        </div>
        {figure ?? <div className={s.art}><GuideArt illustration={illustration} /></div>}
      </div>
    </header>
  );
}
