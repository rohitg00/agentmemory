import { Article, DocPage } from "./Doc";
import type { Segment, TrustPage } from "@/lib/trust-pages";

function renderSegment(segment: Segment, key: number) {
  if (typeof segment === "string") return segment;
  if ("href" in segment) {
    const external = segment.href.startsWith("http");
    return (
      <a key={key} href={segment.href} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
        {segment.text}
      </a>
    );
  }
  return <code key={key}>{segment.code}</code>;
}

export function TrustPageView({ page, eyebrow }: { page: TrustPage; eyebrow: string }) {
  return (
    <DocPage
      eyebrow="Project"
      illustration={eyebrow === "About" ? "stack" : "contact"}
      title={page.title}
      lede={page.lede}
      actions={eyebrow === "About" ? <a href="/contact">Contact maintainers <span aria-hidden>→</span></a> : <a href="/security">Security policy <span aria-hidden>→</span></a>}
    >
      <Article>
        {page.sections.flatMap((section) => [
          <h2 key={section.heading}>{section.heading}</h2>,
          ...section.paragraphs.map((paragraph, i) => (
            <p key={`${section.heading}-${i}`}>{paragraph.map(renderSegment)}</p>
          )),
        ])}
      </Article>
    </DocPage>
  );
}
