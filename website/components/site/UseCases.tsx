"use client";

import { Fragment, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { IMPORT_FILES, importPreview, INSTALL_CMD, src } from "@/lib/site";
import { CopyButton } from "./client";
import s from "./UseCases.module.css";

const LOGO = {
  claude: "https://github.com/anthropics.png",
  grok: "https://svgl.app/library/grok-light.svg",
  codex: "https://github.com/openai.png",
};

function st(i: number): CSSProperties {
  return { "--i": i } as CSSProperties;
}

function Win({
  title,
  logo,
  dim,
  className,
  children,
}: {
  title: string;
  logo?: string;
  dim?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`${s.win} ${dim ? s.dim : ""} ${className ?? ""}`}>
      <div className={s.bar}>
        {logo && <img src={logo} alt="" width={14} height={14} className={s.barLogo} />}
        <span className={`mono ${s.barTitle}`}>{title}</span>
      </div>
      <div className={s.winBody}>{children}</div>
    </div>
  );
}

function Mem({ tag, children, i }: { tag: string; children: ReactNode; i: number }) {
  return (
    <div className={`${s.step} ${s.mem}`} style={st(i)}>
      <span className={`mono ${s.memTag}`}>{tag}</span>
      <span>{children}</span>
    </div>
  );
}

function L({ i, children, className }: { i: number; children: ReactNode; className?: string }) {
  return (
    <div className={`${s.step} ${s.tl} ${className ?? ""}`} style={st(i)}>
      {children}
    </div>
  );
}

function Transfer() {
  return (
    <svg className={s.transfer} viewBox="0 0 68 44" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="3">
      <g>
        <path strokeDasharray="3 13" d="M8 10h32M4 18h32M4 26h32M8 34h32" />
        <path strokeDasharray="3 5" d="M16 14h24M8 22h24M16 30h24" />
        <path strokeDasharray="3 1" d="M40 2h4M40 6h8M40 10h12M36 14h20M32 18h28M28 22h36M32 26h28M36 30h20M40 34h12M40 38h8M40 42h4" />
      </g>
    </svg>
  );
}

function AgentsScene() {
  const [other, setOther] = useState<"grok" | "codex">("grok");
  return (
    <div className={s.agents}>
      <span className={s.phase}>Capture</span>
      <Win title="claude-code · monday 14:02" logo={LOGO.claude}>
        <L i={0}>
          <span className={s.ccPrompt}>&gt;</span> fix login failing after ~15 minutes
        </L>
        <L i={1}>
          <span className={s.ccDot}>⏺</span> Edit(src/auth/refresh.ts)
        </L>
        <L i={2}>
          <span className={s.ccDot}>⏺</span> Bash(npm test -- auth)
        </L>
        <L i={3} className={s.ccOut}>
          ⎿ 41 passed
        </L>
        <L i={4} className={s.hookLine}>
          PostToolUse → agentmemory
        </L>
      </Win>

      <Transfer />
      <span className={s.phase}>Stored memory</span>
      <div className={`${s.step} ${s.hubCard}`} style={st(5)}>
        <span className={`mono ${s.hubHead}`}>AgentMemory · :3111</span>
        <span>Session tokens expire after 15 minutes. Refresh runs in src/auth/refresh.ts.</span>
        <span className={`mono ${s.hubFrom}`}>Claude Code · Monday</span>
      </div>

      <Transfer key={other} />
      <div className={s.destination}>
        <span className={s.phase}>Recall</span>
        <div className={s.switch} role="group" aria-label="Second agent">
          <button type="button" aria-pressed={other === "grok"} onClick={() => setOther("grok")}>
            Grok Build
          </button>
          <button type="button" aria-pressed={other === "codex"} onClick={() => setOther("codex")}>
            Codex
          </button>
        </div>
      </div>
      <div className={s.result} aria-live="polite">
        {other === "grok" ? (
          <Win title="Grok Build · tuesday 10:15" logo={LOGO.grok} key="grok">
            <div className={s.editorChat}>
              <div className={s.files} aria-hidden="true">
                <span className="mono">src</span>
                <span className="mono">  auth</span>
                <span className={`mono ${s.fileOn}`}>    refresh.ts</span>
                <span className="mono">    session.ts</span>
              </div>
              <div className={s.chat}>
                <L i={6} className={s.bubble}>
                  why does login fail after 15 minutes?
                </L>
                <L i={7} className={s.toolChip}>
                  memory_recall · 1 result
                </L>
                <L i={8} className={s.reply}>
                  Fixed Monday in refresh.ts, from a Claude Code session. This route skips that middleware.
                </L>
              </div>
            </div>
          </Win>
        ) : (
          <Win title="codex · tuesday 10:15" logo={LOGO.codex} key="codex">
            <L i={6}>
              <span className={s.ccPrompt}>›</span> why does login fail after 15 minutes?
            </L>
            <L i={7} className={s.ccOut}>
              • Called agentmemory.memory_recall
            </L>
            <L i={8}>
              Fixed Monday in refresh.ts, from a Claude Code session. This route skips that middleware.
            </L>
          </Win>
        )}
      </div>
    </div>
  );
}

function ContextScene() {
  return (
    <div className={s.single}>
      <Win title="claude-code · ~/acme-api" logo={LOGO.claude}>
        <div className={`${s.step} ${s.welcome}`} style={st(0)}>
          <span>✻ Welcome to Claude Code</span>
          <span className={s.muted}>cwd: ~/acme-api</span>
        </div>
        <Mem tag="SessionStart · agentmemory · 3 memories" i={1}>
          pnpm workspace. Tests run with pnpm vitest run. Never edit src/generated/, it is built from the schema.
        </Mem>
        <L i={2}>
          <span className={s.ccPrompt}>&gt;</span> run the tests
        </L>
        <L i={3}>
          <span className={s.ccDot}>⏺</span> Bash(pnpm vitest run)
        </L>
        <L i={4} className={s.ccOut}>
          ⎿ 212 passed
        </L>
      </Win>
    </div>
  );
}

function HandoffScene() {
  return (
    <div className={s.handoff}>
      <Win title="monday 18:40" logo={LOGO.claude} dim>
        <L i={0}>
          <span className={s.ccDot}>⏺</span> Edit(routes/orders.ts)
        </L>
        <L i={1} className={s.ccOut}>
          ⎿ 3 of 5 routes moved to refresh tokens
        </L>
        <L i={2} className={s.muted}>
          laptop closed. session ended.
        </L>
      </Win>
      <div className={`${s.step} ${s.night}`} style={st(3)}>
        <span className="flow-arrow" aria-hidden="true" />
        <span className="mono">overnight</span>
      </div>
      <Win title="tuesday 09:12" logo={LOGO.claude}>
        <L i={4}>
          <span className={s.ccPrompt}>&gt;</span> /handoff
        </L>
        <Mem tag="last session · monday 18:40" i={5}>
          Moving auth to refresh tokens. 3 of 5 routes done. Where should the refresh token go?
        </Mem>
        <L i={6}>
          Next up is routes/billing.ts. Should I use a cookie or a header?
        </L>
      </Win>
    </div>
  );
}

function LessonScene() {
  return (
    <div className={s.lesson}>
      <ol className={s.timeline}>
        <li className={`${s.step} ${s.node}`} style={st(0)}>
          <span className={`mono ${s.when}`}>week 1</span>
          <span className={s.say}>&quot;Never mock the database in integration tests.&quot;</span>
          <span className={s.muted}>you correct the agent once</span>
        </li>
        <li className={`${s.step} ${s.node}`} style={st(1)}>
          <span className={`mono ${s.when}`}>saved</span>
          <span className={s.say}>/lesson</span>
          <span className={s.conf}>
            <span className="mono">confidence</span>
            <span className={s.meter}>
              <span />
            </span>
          </span>
        </li>
        <li className={`${s.step} ${s.node}`} style={st(2)}>
          <span className={`mono ${s.when}`}>week 3</span>
          <span className={s.say}>&quot;write an integration test for checkout&quot;</span>
          <span className={s.muted}>similar work starts</span>
        </li>
      </ol>
      <Win title="claude-code · week 3" logo={LOGO.claude}>
        <Mem tag="lesson · resurfaced before similar work" i={3}>
          Never mock the database in integration tests. Use the test container.
        </Mem>
        <L i={4}>
          <span className={s.ccDot}>⏺</span> Write(test/checkout.test.ts)
        </L>
        <L i={5} className={s.ccOut}>
          ⎿ uses the test container, no database mock
        </L>
      </Win>
    </div>
  );
}

const CODE = [
  "export async function refresh(req, res, next) {",
  "  const token = readSession(req);",
  "  if (!token) return next();",
  "  if (expiresWithin(token, 60)) {",
  "    await rotate(token);",
  "  }",
  "  return next();",
  "}",
];

function WhyScene() {
  return (
    <div className={s.single}>
      <Win title="src/auth/refresh.ts">
        <div className={s.editor}>
          {CODE.map((line, n) => (
            <div key={n} className={`${s.codeLine} ${n === 3 ? s.codeOn : ""}`}>
              <span className={`mono ${s.ln}`}>{40 + n - 1}</span>
              <span className={`mono ${s.code}`}>{line}</span>
              {n === 3 && <span className={`mono ${s.blame} ${s.step}`} style={st(0)}>a41c9e2 · fix</span>}
            </div>
          ))}
          <div className={`${s.step} ${s.pop}`} style={st(1)}>
            <span className={`mono ${s.popCmd}`}>/commit-context src/auth/refresh.ts:42</span>
            <span className={`mono ${s.memTag}`}>session · monday 14:02 · claude-code</span>
            <span>Tokens expired at 15 minutes under load. Refresh moved into middleware so every route rotates early.</span>
            <span className={`mono ${s.memTag}`}>2 failing auth tests, then 41 passing</span>
          </div>
        </div>
      </Win>
    </div>
  );
}

const TRANSCRIPT_IMPORT = INSTALL_CMD + " import-jsonl";
const CHECKPOINT_PREVIEW = "agentmemory import entire --dry-run";

const FILE_EXAMPLES = IMPORT_FILES.flatMap(({ examples }) => examples);

function Command({ text }: { text: string }) {
  return text.split(" ").map((token, index) => (
    <Fragment key={index}>{index > 0 && " "}<span className={s.token}>{token}</span></Fragment>
  ));
}

function ImportScene() {
  const [example, setExample] = useState(FILE_EXAMPLES[0]);
  const command = importPreview(example);
  return (
    <div className={s.importGrid}>
      <Win title="Local file · Project memories" className={s.fileImport}>
        <div>
          <label htmlFor="uc-import-source" className={s.phase}>Import source</label>
          <div className={s.sourcePicker}>
            <select
              id="uc-import-source"
              value={example.source}
              onChange={(e) => setExample(FILE_EXAMPLES.find(({ source }) => source === e.target.value) ?? FILE_EXAMPLES[0])}
            >
              {IMPORT_FILES.map(({ group, examples }) => (
                <optgroup label={group} key={group}>
                  {examples.map(({ source, name }) => <option key={source} value={source}>{name}</option>)}
                </optgroup>
              ))}
            </select>
          </div>
        </div>
        <div aria-live="polite" aria-atomic="true">
          <code className={s.preview} key={example.source}><Command text={command} /></code>
          <p className={s.hint}>
            {example.hint ?? "Preview your messages only. Check for old questions or requests you no longer want in memory."}
          </p>
        </div>
        <div className={s.importActions}>
          <a href={src.importGuide}>File import guide</a>
          <CopyButton key={example.source} text={command} label="Copy file preview command" className={s.copy}
            labels={{ idle: "Copy preview", done: "Copied" }} />
        </div>
      </Win>
      <Win title="Entire · Project memories">
        <L i={0}><span className={s.ccPrompt}>$</span> <Command text={CHECKPOINT_PREVIEW} /></L>
        <div className={s.importActions}>
          <a href={src.entire}>Checkpoint guide</a>
          <CopyButton text={CHECKPOINT_PREVIEW} label="Copy Entire preview command" className={s.copy}
            labels={{ idle: "Copy preview", done: "Copied" }} />
        </div>
      </Win>
      <Win title="Claude Code · Session Replay">
        <L i={1}><span className={s.ccPrompt}>$</span> <Command text={TRANSCRIPT_IMPORT} /></L>
        <div className={s.importActions}>
          <span>Start the local server first.</span>
          <CopyButton text={TRANSCRIPT_IMPORT} label="Copy Claude Code import command" className={s.copy}
            labels={{ idle: "Copy command", done: "Copied" }} />
        </div>
      </Win>
    </div>
  );
}

interface UseCase {
  id: string;
  title: string;
  why: string;
  prompt?: string;
  scene: () => ReactNode;
}

const CASES: UseCase[] = [
  {
    id: "agents",
    title: "Switch agents",
    why: "Claude Code fixed a login bug on Monday. On Tuesday, another agent finds the same fix through memory_recall.",
    prompt: "Search project memory for the 15-minute login timeout. Which file changed and how did we test it?",
    scene: () => <AgentsScene />,
  },
  {
    id: "context",
    title: "Project setup",
    why: "A session hook loads the project’s test command and the rule about generated files before the first prompt.",
    prompt: "Check project memory for the test command and any generated files to avoid.",
    scene: () => <ContextScene />,
  },
  {
    id: "handoff",
    title: "Resume work",
    why: "Three routes are done. The handoff gives the next session a starting point and a question to settle before editing.",
    prompt: "Summarize the last session. Which routes still need work and what decisions are open?",
    scene: () => <HandoffScene />,
  },
  {
    id: "lesson",
    title: "Save a lesson",
    why: "Save the team’s database testing rule as a lesson so the next agent can find it when working on checkout.",
    prompt: "Save a project lesson to use the test container instead of a database mock in integration tests.",
    scene: () => <LessonScene />,
  },
  {
    id: "why",
    title: "Trace a commit",
    why: "The commit message says “fix”. The linked session explains why the middleware refreshes tokens a minute early.",
    prompt: "Find the session behind src/auth/refresh.ts:42. Why does it refresh tokens early?",
    scene: () => <WhyScene />,
  },
  {
    id: "import",
    title: "Import history",
    why: "File and Entire imports require AgentMemory 0.9.39 or later. For files, replace the example path and project with yours.",
    scene: () => <ImportScene />,
  },
];

function PanelBody({ c }: { c: UseCase }) {
  return (
    <>
      <p className={s.why}>{c.why}</p>
      <div className={s.stage}>{c.scene()}</div>
      {c.prompt && (
        <div className={s.example}>
          <code>{c.prompt}</code>
          <CopyButton
            text={c.prompt}
            label={`Copy prompt for ${c.title}`}
            className={s.copy}
            labels={{ idle: "Copy prompt", done: "Copied" }}
          />
        </div>
      )}
    </>
  );
}

export function UseCases() {
  const [active, setActive] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const last = CASES.length - 1;
    let next = -1;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") next = i === last ? 0 : i + 1;
    if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = i === 0 ? last : i - 1;
    if (e.key === "Home") next = 0;
    if (e.key === "End") next = last;
    if (next < 0) return;
    e.preventDefault();
    setActive(next);
    tabs.current[next]?.focus();
  };

  return (
    <section id="use-cases" className={s.section} aria-labelledby="uc-title">
      <div className="wrap">
        <h2 id="uc-title" className="sr-only">Example sessions</h2>
        <div className={s.tabs} role="tablist" aria-label="Use cases">
          {CASES.map((u, i) => (
            <button
              key={u.id}
              ref={(el) => {
                tabs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`uc-tab-${u.id}`}
              aria-selected={i === active}
              aria-controls="uc-panel"
              tabIndex={i === active ? 0 : -1}
              className={s.tab}
              onClick={() => setActive(i)}
              onKeyDown={(e) => onKey(e, i)}
            >
              <span aria-hidden="true" className={`mono ${s.num}`}>{String(i + 1).padStart(2, "0")}</span>
              <span>{u.title}</span>
            </button>
          ))}
        </div>

        <div className={s.panels} data-scene={CASES[active].id}>
          {CASES.map((u, i) =>
            i === active ? (
              <div key={u.id} id="uc-panel" tabIndex={0} role="tabpanel" aria-labelledby={`uc-tab-${u.id}`} className={s.panel}>
                <PanelBody c={u} />
              </div>
            ) : (
              <div key={`size-${u.id}`} className={`${s.panel} ${s.sizer}`} aria-hidden="true" inert>
                <PanelBody c={u} />
              </div>
            ),
          )}
        </div>
        {CASES[active].id === "import" ? (
          <p className={s.importHelp}>
            Review the filtered text before removing <code>--dry-run</code> to save.
            File imports skip duplicates within each project and agent scope. Add <code>--require-on-device</code> for local indexing.{" "}
            <a href={src.imports}>Compare import options</a>
          </p>
        ) : (
          <p className={`mono ${s.note}`}>These sessions use sample data. Adapt the prompts to your project.</p>
        )}
      </div>
    </section>
  );
}
