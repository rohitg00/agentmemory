import type { Post } from "../research";
import { REPO_URL } from "../site";

const source = (path: string) => `${REPO_URL}/blob/v0.9.37/${path}`;
const recovery = { label: "Recovery test with the state snapshot removed", href: source("eval/runner/workspace-durability.ts") };
const workers = { label: "Two workers, a failed check and a change of instructions", href: source("eval/runner/workspace-jobs.ts") };

export const RETRY_JOB: Post = {
  slug: "retrying-agent-jobs",
  title: "Can an agent retry a job without doing it twice?",
  dek: "We restarted AgentMemory with the state snapshot missing. All 28 finished jobs stayed finished. A worker picked up the one unfinished job at its last checkpoint.",
  date: "2026-12-16",
  order: 6,
  categories: ["engineering"],
  author: "rohit-ghumare",
  tags: ["agent handoff", "workspace jobs", "idempotency", "checkpoints", "recovery"],
  brief: {
    action: "Check who owns the job and which step finished. Retry a lost acknowledgement with its original receipt, revision and step.",
    limit: "The v0.9.37 test kept the recovery files on disk. A remote service must deduplicate its own actions.",
    reference: 1,
  },
  next: "llm-wiki-v2",
  body: [
    {
      kind: "p",
      text: "A release agent posts a build report. It tells the scheduler it finished. Then the connection drops. When the agent comes back, should it post the report again?",
    },
    {
      kind: "p",
      text: "There are two receipts worth looking for. The scheduler can tell you whether it accepted the completion. Only the service that publishes reports can tell you whether a report went live. A transcript of the agent deciding to publish proves neither.",
    },
    { kind: "h2", text: "Take away the snapshot" },
    {
      kind: "p",
      text: "The default file store saves a snapshot every two seconds. We could stop the server at random and hope to catch it between saves. A passing run would leave us wondering whether the timer simply fired first.",
    },
    {
      kind: "p",
      text: "Instead, we gave the server an empty store on restart. In a disposable workspace, a worker claimed each job, saved its progress and acknowledged completion. Four warmups and 24 timed jobs went all the way through. For one more job we stopped just after the checkpoint.[^1]",
    },
    {
      kind: "p",
      text: "We shut down the sandbox, moved the store aside and put only its hidden `.workspace-recovery` directory back in the new store. We kept the sandbox configuration and worker identities intact. Nothing resubmitted the jobs.",
    },
    {
      kind: "table",
      caption: "Three checks after restart, before the active lease expired",
      head: ["Request", "What came back"],
      rows: [
        ["Retry each of the 28 acknowledgements", "All 28 returned `replay: true`."],
        ["Ask for another job", "None available. The unfinished job still belonged to the original worker."],
        ["Check the active job with its original receipt", "The checkpoint still said `Build 24 verified`. The worker completed the job."],
      ],
    },
    {
      kind: "p",
      text: "The empty queue is the easy result to misread. A server that lost every record would also return an empty queue. That’s why the test looks up each finished job by ID and asks the original worker to prove it still owns the last one.",
    },
    { kind: "h2", text: "What made the retry safe?" },
    {
      kind: "p",
      text: "Before changing the live workspace row, AgentMemory writes a recovery copy and waits for the file to sync. An authorized read can repair a missing row from that copy. This lets the server recognize a completed job even when its last snapshot has no record of it.[^2]",
    },
    {
      kind: "p",
      text: "The worker sends its receipt, the instruction revision and the checkpoint step with the acknowledgement. A receipt identifies a particular lease, the time window in which one worker owns the job. Keeping the revision and step stops that worker from signing off on instructions it never followed.[^3]",
    },
    { kind: "h2", text: "Change the instructions mid-job" },
    {
      kind: "p",
      text: "We gave two workers a calendar bug. A year divisible by four looks like a leap year until you try 1900. One worker claimed the job and recorded the failed check. We then added two more test cases, 2000 and 2024, and restarted the server.[^4]",
    },
    {
      kind: "p",
      text: "The worker got back both the failed check from the first revision and the new instructions. It could use the old failure as a clue. To finish, it had to run all three checks against the new revision. In a separate handoff we let a two-second lease expire and watched a second worker claim the job with the first worker’s checkpoint.",
    },
    {
      kind: "cases",
      label: "What should the worker do next?",
      cases: [
        {
          label: "Lost reply",
          result: "The same worker repeats the completed acknowledgement. The server returns `replay: true`.",
          action: "Stop here. The scheduler already recorded completion.",
        },
        {
          label: "New instructions",
          result: "The worker tries to finish with its old revision. The server returns HTTP 409.",
          action: "Read the current revision and run its required checks before acknowledging the new step.",
        },
        {
          label: "New owner",
          result: "A second worker claims the job after the lease expires. The first worker’s receipt now gets HTTP 409.",
          action: "The first worker must stop. The new owner can inspect the checkpoint and verify what remains.",
        },
      ],
    },
    { kind: "h2", text: "The report can still go out twice" },
    {
      kind: "p",
      text: "Move the disconnect one call earlier. The report service accepts the post, but the worker disappears before recording the checkpoint. Its replacement sees an unfinished job. That is exactly what it would see if the first worker had never sent the report.",
    },
    {
      kind: "p",
      text: "For a report that should appear once per build, give the destination a stable key such as `release:build-24:report`. Both workers must use the same key. A lease receipt makes a poor choice because it changes at the very moment you need the destination to recognize a retry.",
    },
    {
      kind: "p",
      text: "If the service cannot deduplicate requests, look up the report before sending it again. If you still cannot tell, leave the job for review. These experiments used local workers and simulated checks. They never contacted a publishing service.[^5]",
    },
  ],
  reproduce: {
    intro: "Use a clean checkout of v0.9.37 with Node.js 24 and the pinned iii 0.25.1 binary installed by AgentMemory. Both runners create disposable workspaces. The first removes the sandbox snapshot after a clean stop. The second tests competing workers. Neither needs an API key.",
    commands: [
      "npm install",
      "npm run build",
      "node --import tsx eval/runner/workspace-durability.ts",
      "node --import tsx eval/runner/workspace-jobs.ts",
    ].join("\n"),
    links: [recovery, workers, { label: "Setup and engine path", href: source("eval/README.md") }],
  },
  references: [
    recovery,
    { label: "File sync and repair on read", href: source("src/state/workspace-recovery.ts") },
    { label: "Lease ownership and acknowledgement checks", href: source("src/functions/workspace-jobs.ts") },
    workers,
    { label: "Workspace operations and external effects", href: source("docs/workspaces.md") },
  ],
};
