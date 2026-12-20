import Link from "next/link";
import {
  BUYING_GUIDES, BUYING_GUIDES_AUTHOR, BUYING_GUIDES_CHECKED_ON, BUYING_GUIDES_MAINTENANCE,
  BUYING_GUIDES_METHOD, DECISIONS, JOB_INPUT, LOCAL_SIDE, buyingGuidePath, getBuyingGuide,
} from "@/lib/buying-guides";
import { SITE_URL } from "@/lib/site";
import { FactLink } from "./FactLink";
import s from "./vs.module.css";

type Guide = NonNullable<ReturnType<typeof getBuyingGuide>>;

export function BuyingGuideIndex() {
  return (
    <section className={s.buying} id="buying-guides">
      <h2>Choose for the work you do</h2>
      <p>Start with the decision you’re making. Each guide shows both setups, prices the same workload and explains what you’d need to move.</p>
      <ul className={s.buyingCards}>
        {BUYING_GUIDES.map((guide) => (
          <li key={guide.slug}>
            <Link href={buyingGuidePath(guide.slug)}>
              <strong>AgentMemory vs {guide.name} <span aria-hidden="true">→</span></strong>
              <span>{guide.title}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function BuyingGuide({ guide }: { guide: Guide }) {
  const sides = [LOCAL_SIDE, guide.peer];
  const costs = [["AgentMemory", guide.agentmemoryCost ?? LOCAL_SIDE.cost], [guide.name, guide.peer.cost]] as const;
  const path = buyingGuidePath(guide.slug);
  const article = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: `AgentMemory vs ${guide.name}: ${guide.title}`,
    description: guide.chooseUs + " " + guide.chooseThem,
    dateModified: BUYING_GUIDES_CHECKED_ON,
    author: { "@type": "Organization", name: BUYING_GUIDES_AUTHOR, url: SITE_URL },
    mainEntityOfPage: SITE_URL + path,
  };
  return (
    <article className={s.buying} aria-label={`Buying guide: AgentMemory vs ${guide.name}`}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(article).replace(/</g, "\\u003c") }} />
      <section id="verdict" className={s.verdict}>
        <h2>Which should I choose?</h2>
        <ul>
          <li>{guide.chooseUs}</li>
          <li>{guide.chooseThem}</li>
          <li>{guide.stay}</li>
        </ul>
      </section>
      <section id="same-job">
        <h2>Same job: save and find one decision</h2>
        <p>Save this example note, then see whether someone can retrieve it in the same project or user scope.</p>
        <blockquote>{JOB_INPUT}</blockquote>
        <div className={s.workflow}>
          {sides.map(({ plan, workflow }, i) => (
            <section key={plan} className={s.workSide}>
              <h3>{plan}</h3>
              <p className={s.methodTag}>{i === 0 ? "Tested firsthand" : "Documented only"}</p>
              <p><FactLink fact={{ value: workflow.setup.text, src: workflow.setup.url }} label={plan + " setup"} /></p>
              <pre tabIndex={0} aria-label={plan + " example"}><code>{workflow.shell ?? workflow.prompt}</code></pre>
              <p>{workflow.result}</p>
            </section>
          ))}
        </div>
      </section>
      <section id="decision-table">
        <h2>Decision table</h2>
        <table role="table" className={s.table}>
          <caption className="sr-only">Documented decision factors by plan or version</caption>
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">Topic</th>
              {sides.map(({ plan }) => <th key={plan} scope="col" role="columnheader">{plan}</th>)}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {DECISIONS.map((decision) => (
              <tr key={decision} role="row">
                <th scope="row" role="rowheader">{decision}</th>
                {sides.map(({ plan, decisions }) => (
                  <td key={plan} role="cell" data-tool={plan}>
                    <FactLink fact={{ value: decisions[decision].text, src: decisions[decision].url }} label={plan + " " + decision} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section id="monthly-cost">
        <h2>Example monthly cost</h2>
        <p>{guide.workload}</p>
        <ul>
          {costs.map(([name, cost]) => <li key={name}><strong>{name}: </strong><FactLink fact={{ value: cost.text, src: cost.url }} label={name + " cost"} /></li>)}
        </ul>
      </section>
      <section id="switching">
        <h2>What switching involves</h2>
        <ul>
          {guide.migration.map(({ text, url }) => <li key={text}><FactLink fact={{ value: text, src: url }} label="migration step" /></li>)}
        </ul>
      </section>
      <footer id="comparison-method">
        <h2>Who prepared this and how we checked it</h2>
        <p>Prepared by the {BUYING_GUIDES_AUTHOR}. Facts checked <time dateTime={BUYING_GUIDES_CHECKED_ON}>{new Date(BUYING_GUIDES_CHECKED_ON).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" })}</time>.</p>
        <p>{BUYING_GUIDES_METHOD}</p>
        <ul>
          {sides.map(({ release }) => <li key={release.url}><FactLink fact={{ value: release.text, src: release.url }} label="release notes" /></li>)}
        </ul>
        <p>{BUYING_GUIDES_MAINTENANCE}</p>
      </footer>
    </article>
  );
}
