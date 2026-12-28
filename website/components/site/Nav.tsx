import Link from "next/link";
import { NAV, REPO_URL } from "@/lib/site";
import { compact, getLiveProjectMeta } from "@/lib/meta";
import { HomeLink, ThemeToggle } from "./client";
import { Logo } from "./Logo";
import { PrimaryNav } from "./PrimaryNav";
import s from "./Nav.module.css";

export async function Nav() {
  const meta = await getLiveProjectMeta();
  const stars = `${meta.stars.toLocaleString("en-US")} stars`;
  return (
    <header className={s.bar}>
      <a className={s.skip} href="#after-nav">Skip navigation</a>
      <div className={`wrap ${s.inner}`}>
        <HomeLink className={s.brand} label="agentmemory home">
          <Logo size={28} />
          <span>agentmemory</span>
        </HomeLink>
        <PrimaryNav links={NAV} />
        <div className={s.actions}>
          <a
            className={s.star}
            href={REPO_URL}
            target="_blank"
            rel="noreferrer"
            aria-label={`agentmemory on GitHub, ${stars}`}
            title={stars}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <path
                fill="currentColor"
                d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
              />
            </svg>
            <span className="mono">{compact(meta.stars)}</span>
          </a>
          <ThemeToggle className={s.icon} />
          <Link href="/#install" className={`btn btn-solid ${s.cta}`}>
            Install <span aria-hidden="true">↓</span>
          </Link>
        </div>
      </div>
      <span id="after-nav" className={s.end} tabIndex={-1} />
    </header>
  );
}
