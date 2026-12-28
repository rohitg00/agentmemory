import { FAQ } from "@/lib/site";
import { jsonLdScript } from "@/lib/jsonld";
import s from "./Faq.module.css";

export function Faq() {
  const ld = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: FAQ.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };
  return (
    <section id="faq" className={`wrap ${s.faq}`} aria-labelledby="faq-title">
      <div className={s.head}>
        <h2 id="faq-title">Setup questions</h2>
        <a href="/docs">Read the docs <span aria-hidden="true">→</span></a>
      </div>
      <div className={s.questions}>
        {[FAQ.slice(0, 2), FAQ.slice(2)].map((column, index) => (
          <div key={index}>
            {column.map((f) => (
              <details key={f.q}>
                <summary><span>{f.q}</span></summary>
                <p>
                  {f.a}
                  {f.guides && (
                    <span className={s.guides}>
                      {f.guides.map(({ label, href }) => (
                        <a key={href} className={s.guide} href={href}>{label} <span aria-hidden="true">↗</span></a>
                      ))}
                    </span>
                  )}
                </p>
              </details>
            ))}
          </div>
        ))}
      </div>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(ld) }} />
    </section>
  );
}
