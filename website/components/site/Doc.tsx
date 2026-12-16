import { Children, isValidElement, type ReactNode } from "react";
import { headingId } from "@/lib/research";
import { Nav } from "./Nav";
import { Footer } from "./Footer";
import { GuideHeader } from "./GuideHeader";
import type { Illustration } from "./GuideArt";
import { TocSpy } from "./client";
import s from "./Doc.module.css";

export function DocPage({
  eyebrow,
  illustration,
  title,
  lede,
  actions,
  children,
}: {
  eyebrow: string;
  illustration: Illustration;
  title: string;
  lede: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <Nav />
      <main className={s.main}>
        <GuideHeader illustration={illustration} eyebrow={eyebrow} title={title} lede={lede}>{actions}</GuideHeader>
        <div className="wrap">
          <div className={s.body}>{children}</div>
        </div>
      </main>
      <Footer />
    </>
  );
}

export function Prose({ children }: { children: ReactNode }) {
  return <div className={s.prose}>{children}</div>;
}

export function Article({ children }: { children: ReactNode }) {
  const sections: { id: string; title: string }[] = [];
  const content = Children.map(children, (child) => {
    if (!isValidElement<{ children: ReactNode }>(child) || child.type !== "h2") return child;
    const title = child.props.children;
    if (typeof title !== "string") return child;
    const id = headingId(title);
    sections.push({ id, title });
    return <h2 id={id}><a href={`#${id}`}>{title}</a></h2>;
  });
  const links = sections.map(({ id, title }) => <a key={id} href={`#${id}`}>{title}</a>);

  return (
    <div className={s.layout}>
      <nav className={s.index} aria-label="On this page" data-toc="">
        <span className="mono">On this page</span>
        {links}
      </nav>
      <details className={s.jump}>
        <summary>On this page</summary>
        {links}
      </details>
      <article><Prose>{content}</Prose></article>
      <TocSpy />
    </div>
  );
}
