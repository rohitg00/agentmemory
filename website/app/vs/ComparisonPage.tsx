import type { ReactNode } from "react";
import Link from "next/link";
import { Nav } from "@/components/site/Nav";
import { Footer } from "@/components/site/Footer";
import { CHECKED_ON } from "@/lib/compare";
import s from "./vs.module.css";

export function ComparisonPage({ children }: { children: ReactNode }) {
  return (
    <>
      <Nav />
      <main>
        {children}
        <div className="wrap">
          <aside className={s.evidence} aria-label="About this comparison">
            <div>
              <h2>How we compared these tools</h2>
              <p>Each feature links to the project or its documentation. We checked these sources on{" "}
                <time dateTime={CHECKED_ON}>{new Date(CHECKED_ON).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" })}</time>.
                Our local benchmarks compare retrieval methods within agentmemory. We haven’t run the other products on the same setup.</p>
            </div>
            <Link href="/benchmarks">Explore benchmarks <span aria-hidden="true">→</span></Link>
          </aside>
        </div>
      </main>
      <Footer />
    </>
  );
}
