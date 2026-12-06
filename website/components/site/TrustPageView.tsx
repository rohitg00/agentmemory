import { Fragment } from "react";
import { DocPage, Prose } from "./Doc";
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
    <DocPage eyebrow={eyebrow} title={page.title} lede={page.lede}>
      <Prose>
        {page.sections.map((section) => (
          <Fragment key={section.heading}>
            <h2>{section.heading}</h2>
            {section.paragraphs.map((paragraph, i) => (
              <p key={i}>{paragraph.map(renderSegment)}</p>
            ))}
          </Fragment>
        ))}
      </Prose>
    </DocPage>
  );
}
