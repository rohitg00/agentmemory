import type { ReactNode } from "react";
import Link from "next/link";
import { Nav } from "@/components/site/Nav";
import { Footer } from "@/components/site/Footer";
import { CHECKED_ON } from "@/lib/compare";
import s from "./vs.module.css";

export function ComparisonPage({ children, checkedOn = CHECKED_ON }: { children: ReactNode; checkedOn?: string }) {
  return (
    <>
      <Nav />
      <main>
        {children}
        <div className="wrap">
          <aside className={s.evidence} aria-label="About this comparison">
            <div>
              <h2>Feature sources</h2>
              <p>Each feature links to the project or its documentation. We checked these sources on{" "}
                <time dateTime={checkedOn}>{new Date(checkedOn).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" })}</time>.</p>
            </div>
            <Link href="/benchmarks">Explore all eight AgentMemory benchmarks <span aria-hidden="true">→</span></Link>
          </aside>
        </div>
      </main>
      <Footer />
    </>
  );
}
