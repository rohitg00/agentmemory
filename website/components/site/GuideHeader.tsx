import type { ReactNode } from "react";
import s from "./GuideHeader.module.css";

export function GuideHeader({
  eyebrow,
  title,
  lede,
  children,
}: {
  eyebrow: string;
  title: string;
  lede: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="wrap">
      <div className={s.head}>
        <div>
          <span className="eyebrow">{eyebrow}</span>
          <h1>{title}</h1>
          <p>{lede}</p>
        </div>
        {children && <div className={s.actions}>{children}</div>}
      </div>
    </header>
  );
}
