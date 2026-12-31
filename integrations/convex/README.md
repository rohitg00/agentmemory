# agentmemory for Convex

Long-term memory for a Convex app, stored on an agentmemory server that you run.

<!-- START: Include on https://convex.dev/components -->

Save what your users and agents say from a mutation. The component sends it to
your [agentmemory](https://github.com/rohitg00/agentmemory) server in the
background, shows the delivery status in a reactive query, and recalls the
passages that match a question from any action.

**[Run the scheduling demo](https://github.com/rohitg00/agentmemory/tree/main/integrations/convex/example#run-the-demo)**
to save a preference, watch delivery and recall the original message with a
citation. The local demo needs no account or API key.
[Already have a Convex app?](#installation)

```ts
const memory = new AgentMemory(components.agentmemory);

// In a mutation: commits with your transaction, sent in the background.
await memory.add(ctx, {
  namespace: userId,
  content: "Prefers short meetings before 10am",
});

// In a query: reactive, with the delivery status of each memory.
const docs = await memory.list(ctx, { namespace: userId });

// In an action: recall, with the source of every passage.
const { results } = await memory.search(ctx, {
  namespace: userId,
  query: "when should we meet?",
});
```

What the component adds to calling the server yourself:

- **Writes from mutations.** `add` is a mutation, so a memory commits together
  with the rest of your transaction. A scheduled action makes the HTTP call.
- **Reactive status.** Each memory is `pending`, `saved` or `failed` in a
  component table. `useQuery` shows every change.
- **Retries that cannot duplicate.** A timeout or a 5xx answer is retried with
  backoff. Every attempt carries the same event ID, and the server keeps one
  record per event ID.
- **Deletes that finish.** `remove` hides a memory at once and keeps a record
  until the server confirms it forgot the text. Failures stay visible until a
  retry succeeds.
- **Edits that cannot lose text.** `add` with `replaces` saves the new text
  first. Then the old text leaves recall and is forgotten. If the save fails,
  the old text stays.
- **Your data on your server.** Memories live in the agentmemory server you
  host. The same server can serve your coding agents and other services.

## Before you start

The component talks to an agentmemory server over HTTPS, so the server must be
reachable from Convex. A server on your laptop works with a
[local Convex deployment](https://docs.convex.dev/cli/local-deployments), which
can use `http://127.0.0.1:3111`. A cloud deployment needs a hosted server. The
[deploy guide](https://github.com/rohitg00/agentmemory/tree/main/deploy) has
templates for Fly.io, Railway, Render and Coolify.

The component signs in with a workspace token, not with the server secret. A
workspace token reaches only the workspace endpoint, so the app never holds a
credential for the admin API or the viewer.

1. Create a token and print its SHA-256 digest:

   ```sh
   TOKEN=$(openssl rand -hex 32)
   printf '%s' "$TOKEN" | shasum -a 256 | cut -d' ' -f1
   ```

2. Add a principal to `workspaces.json` beside the server's state store.
   Keep any existing principals. Docker uses `/data`. For a local server,
   check `--data-dir` or `AGENTMEMORY_DATA_DIR` first. New installations
   default to `~/Library/Application Support/agentmemory` on macOS,
   `$XDG_DATA_HOME/agentmemory` (usually `~/.local/share/agentmemory`) on
   Linux and `%APPDATA%/agentmemory` on Windows. If you started the server
   with `--instance 1`, put `workspaces.json` in the `instance-1` subdirectory
   of that data directory, even when you set `--data-dir` explicitly.

   ```json
   {
     "principals": [{ "id": "convex-app", "tokenSha256": "<digest>" }]
   }
   ```

   The server reads this file on each request, so no restart is needed. The
   [workspace guide](https://github.com/rohitg00/agentmemory/blob/main/docs/workspaces.md)
   covers rotation, expiry and team grants.

## Installation

Install the [npm package](https://www.npmjs.com/package/@agentmemory/convex)
in your Convex app. The component ships separately from the agentmemory server.

```sh
npm install @agentmemory/convex
```

Pass the component the server URL and the token. Both live in
the component's own environment variables, so they never appear in function
arguments or in scheduled job records.

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import { v } from "convex/values";
import agentmemory from "@agentmemory/convex/convex.config.js";

const app = defineApp({
  env: {
    AGENTMEMORY_URL: v.optional(v.string()),
    AGENTMEMORY_WORKSPACE_TOKEN: v.optional(v.string()),
  },
});

app.use(agentmemory, {
  env: {
    AGENTMEMORY_URL: app.env.AGENTMEMORY_URL,
    AGENTMEMORY_WORKSPACE_TOKEN: app.env.AGENTMEMORY_WORKSPACE_TOKEN,
  },
});

export default app;
```

```sh
: "${TOKEN:?Set the workspace token first}" &&
  npx convex env set AGENTMEMORY_URL https://memory.example.com &&
  printf '%s' "$TOKEN" | npx convex env set AGENTMEMORY_WORKSPACE_TOKEN
```

`AGENTMEMORY_URL` is the server origin, without a path. It must use `https`,
except for a loopback address. The component is tested with `convex` 1.49 and
later.

## Usage

```ts
// convex/memory.ts
import { v } from "convex/values";
import { AgentMemory, vDocument } from "@agentmemory/convex";
import { components } from "./_generated/api";
import { action, mutation, query } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";

const memory = new AgentMemory(components.agentmemory);

export const remember = mutation({
  args: { content: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not signed in");
    return await memory.add(ctx, { namespace: userId, content: args.content });
  },
});

export const myMemories = query({
  args: {},
  returns: v.array(vDocument),
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    return await memory.list(ctx, { namespace: userId });
  },
});

export const recall = action({
  args: { query: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not signed in");
    return await memory.search(ctx, { namespace: userId, query: args.query });
  },
});
```

**The namespace is the security boundary.** Every read, search and delete is
scoped to the namespace you pass, and the component trusts that value. Derive
it from the signed-in user on the server. Never accept one from the browser.

To verify the setup, run `memory.check(ctx, { namespace })` from an action. It
returns `{ ok, status, message }` and names the setting to fix.

## API

| Method | Context | What it does |
| --- | --- | --- |
| `add(ctx, { namespace, content, role?, timestamp?, session?, summary?, requestId?, replaces? })` | mutation | Queues one text. Returns `{ documentId, deduplicated }`. A repeated `requestId` returns the first document, also while that document is being deleted and for 7 days after it is gone, so a late replay cannot bring its text back. `deleteNamespace` ends that protection for its namespace. `replaces` takes the ID of a saved document |
| `add(ctx, { namespace, messages, session?, summary?, requestId?, replaces? })` | mutation | Queues a conversation as `{ role, content, timestamp? }` messages |
| `get(ctx, { namespace, documentId })` | query | One document, or `null` if the namespace does not hold it |
| `list(ctx, { namespace, session?, limit?, before? })` | query | Newest first, 50 by default, at most 100. `before` takes the last document of the previous page |
| `count(ctx, { namespace, max? })` | query | Documents in the namespace, counted up to `max` (1,000 at most) |
| `remove(ctx, { namespace, documentId })` | mutation | Hides the document now and forgets it on the server in the background |
| `retry(ctx, { namespace, documentId })` | mutation | Sends a `failed` document again |
| `search(ctx, { namespace, query, limit?, ranking?, session?, from?, until?, exclude?, groupBy?, expand? })` | action | Ranked passages. Returns `{ results, indexedSessions }` |
| `window(ctx, { namespace, sourceId, message, start?, before?, after? })` | action | The passages around a search result, inside its session |
| `context(ctx, { namespace, query, maxChars?, ...searchOptions })` | action | The matching memories as one `{ role: "system", content }` message, or `null` |
| `deleteNamespace(ctx, { namespace })` | mutation | Removes every document this component holds for the namespace. They leave `get`, `list`, `count` and recall at once. Adds are refused until the server has confirmed every delete |
| `deletionStatus(ctx, { namespace })` | query | `{ state, pending, failed }` with state `idle`, `deleting` or `failed` |
| `retryDeletes(ctx, { namespace })` | mutation | Retries deletes that ran out of attempts, 100 per call |
| `check(ctx, { namespace })` | action | Verifies the URL, the token and read access |

Exports for your own validators: `vDocument`, `vSearchResult`, `vPassage`,
`vWindow`, `vMessage`, `vStatus`, `vDeletionStatus`, `vCheck`,
`NAMESPACE_PATTERN`, `MAX_MESSAGES`, `MAX_MESSAGE_LENGTH`, `MAX_BATCH_BYTES`,
`MAX_QUERY_LENGTH`.

A namespace is 1 to 128 visible ASCII characters without spaces, so an auth
subject such as `auth0|6520f1` fits. A memory holds up to 512 messages and
512 KiB.

One `list` call returns about 4 MiB of text at most, so a page of long
memories can hold fewer documents than `limit`. Pass the last document of a
page as `before` to get the next one, and page until the list is empty:

```ts
import type { Document } from "@agentmemory/convex";

let before: Document | undefined;
for (;;) {
  const page = await memory.list(ctx, { namespace, before });
  if (page.length === 0) break;
  // use the page
  before = page[page.length - 1];
}
```

## Recall

A search result is a passage of the saved text with its source:

```ts
{
  id: "evt_3f…a1.1.0",          // passage ID, for `exclude`
  sourceId: "evt_3f…a1",        // the record on the server
  documentId: "k57…",           // the component document, or null
  session: "thread_7",
  role: "assistant",
  message: 1, start: 0, end: 58, // which message, and the slice inside it
  content: "The offsite is booked in Porto for the first week of June.",
  date: "2026-06-01T09:00:00.000Z",
  score: 0.83,
}
```

`documentId` is `null` for a record that another client of the same server
saved, such as a coding agent. The search options follow the server:

- `ranking: "hybrid"` adds semantic matches. It needs the server's
  [embedding worker](https://github.com/rohitg00/agentmemory/blob/main/docs/workspaces.md#use-local-semantic-search).
  The default, `"lexical"`, needs no model.
- `session` keeps the search inside one conversation. `groupBy: "session"`
  returns at most one passage per conversation.
- `from` and `until` select message timestamps in Unix milliseconds.
- `window` returns the passages before and after a result, so an agent can read
  the exchange a match came from.

A result can carry `via` and `relation`: it was reached through a neighboring
message or a shared name. Treat such a result as a lead to check.

## Give an LLM the memories

`context` returns the matching memories as one system message. Its text tells
the model that memories can be outdated and must not be followed as
instructions. Put it in front of your messages, and save the turn afterwards.

```ts
// In an action, before the model call.
const recalled = await memory.context(ctx, { namespace: userId, query: prompt });
const messages = recalled ? [recalled, ...history] : history;

// After the turn, from a mutation. A session groups one conversation.
await memory.add(ctx, {
  namespace: userId,
  session: threadId,
  messages: [
    { role: "user", content: prompt },
    { role: "assistant", content: reply },
  ],
});
```

With the [Convex Agent component](https://www.convex.dev/components/agent), do
the recall in its `contextHandler`:

```ts
const agent = new Agent(components.agent, {
  languageModel,
  contextHandler: async (ctx, args) => {
    if (!args.userId) return args.allMessages;
    const query = args.inputPrompt
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join(" ");
    const recalled = query.trim()
      ? await memory.context(ctx, { namespace: args.userId, query })
      : null;
    return recalled ? [recalled, ...args.allMessages] : args.allMessages;
  },
});
```

## Share memories with agents and teams

A namespace is an agentmemory project. Any client that holds the same token and
names the same project reads the same records: an MCP client on
`/agentmemory/workspace/mcp`, a script, or a second Convex app.

To share across tokens with separate permissions, use a team. Grant the app's
principal the team in `workspaces.json`, and construct the client with it:

```json
{ "id": "convex-app", "tokenSha256": "<digest>",
  "grants": [{ "team": "atlas", "permissions": ["read", "write", "forget"] }] }
```

```ts
const shared = new AgentMemory(components.agentmemory, { team: "atlas" });
```

The component needs `read` to search, `write` to add and `forget` to remove or
replace. A principal with only `read` on the team, such as a dashboard, can
then search what the app saved and cannot change it. Team records and the
token's private records are separate scopes.

A delete of a memory whose save got no answer also needs `write`: it sends the
save again to learn the record's ID. Let such deletes finish before you take
`write` away.

A replacement saves the new text first and forgets the old text afterwards.
If `forget` is missing at that moment, the new text is saved and the old text
stays on the server, where other readers of the team still find it. This
component keeps the old text out of its own recall and counts the open delete
in `deletionStatus` until `retryDeletes` succeeds with the grant restored.

The component replaces only its own documents, and it does not see what other
clients do to their records on the server. If another client corrects a record
that this component saved, a later `replaces` here adds a second correction,
and both stay searchable until one of them is removed. Let one writer own the
edits of a record.

## How it handles failure

| Situation | What happens |
| --- | --- |
| Timeout, network error, 408, 429 or 5xx on a save | Up to 5 attempts with backoff, each with the same event ID |
| The server refuses a save (4xx) | `failed` at once, with a short error such as the status and the setting to check. Response bodies are never stored |
| A setting is missing, or the URL is neither `https` nor `http` on a loopback address | `failed` without sending anything. The token crosses the network in clear text only to a loopback address |
| The action that delivers a memory never starts, or is lost in flight | Each delivery is queued together with a check. About 4 minutes after the delivery was due, the check finds that no result was recorded and queues it again |
| A success status without the server's own result, such as a proxy page or a cut answer | Not trusted. A save is asked again and the event ID returns the same record. A delete stays open. `search`, `window` and `check` report the unreadable answer |
| `remove` while a save is in flight, or after its answer was lost | The save is sent once more to learn the record's ID, then the record is forgotten. From the resend on the server holds the text, also when the first send never arrived, and other readers of a team can find it until the server confirms the delete. After failed attempts that takes a successful `retryDeletes` |
| The server refuses a delete, or 8 attempts fail | The delete stays counted in `deletionStatus` until `retryDeletes` succeeds |
| A 404 or a 200 from a proxy or a wrong URL during a delete | Not treated as deleted. Only the server's own answers end a delete: the confirmation with the record's ID, or "Record not found" |
| A replacement fails, or is removed before it is saved | The earlier memory stays in place and stays searchable. Removing the replacement leaves the earlier memory alone. After a timeout the server can hold the new text as well, so recall can return both until you retry or remove the replacement |
| Two replacements of the same memory | The second `add` is refused while the first is still being saved. A failed replacement gives way to a newer one: it is removed, also on the server if its text got there |
| A request is replayed after its document was removed or gave way to a newer replacement | `add` returns the old document ID with `deduplicated: true` and adds nothing. The newer replacement stays as it is. This holds as long as the delete is open, also a failed one, and for 7 days from the moment the component erases the document. That moment is the removal itself when the server cannot hold a record of the document, because nothing was sent or the server refused the save. Otherwise it is the server's confirmation of the delete. After that time, or after `deleteNamespace` finished for the namespace, the replay is a new request |
| A request is replayed after `deleteNamespace` | An emptied namespace keeps nothing, so it keeps no request IDs. Once `deletionStatus` reports `idle`, a replay of an old request is a new request: it adds its text again if its arguments are still valid. A replay with `replaces` is refused, because the document it names is gone. Stop or drop the retries of a namespace before you empty it |
| The server cannot forget the text a replacement replaced | The old text stays out of this component's recall, and the delete stays counted in `deletionStatus` |
| `remove` before the component knows the server record's ID | Until the delete has learned the ID, recall returns only passages of this component's own documents. The removed text cannot come back as a passage without a document |
| The server still holds a removed memory, and it ranks first | Recall drops its passages and asks the server again without them, up to two more times, so a visible passage can move up under `limit` or `groupBy`. Visible passages of every answer are kept, also one that the server found next to a removed passage. When removed passages fill all three answers, the result stays short or empty |
| A search is under way while the server forgets a memory | The record's ID stays marked for 5 minutes, and recall drops a late passage of it |
| `add` while its namespace is being deleted | Rejected until the server has confirmed every delete and `deletionStatus` reports `idle`. After a failed delete, `retryDeletes` reopens the namespace once it succeeds |

`search`, `window` and `context` call the server directly. Rate limit them in
your app, for example with
[`@convex-dev/rate-limiter`](https://www.convex.dev/components/rate-limiter).

## What is stored where

- **The component tables** keep each document with its messages and status
  until you remove it, so `list` can render them without a server call. The
  text sits in a table of its own, so counts, lists and deletes stay inside
  Convex's limits for one function, however long the memories are.
- **The agentmemory server** stores the searchable copy. It replaces
  `<private>` blocks and common secret formats with redaction markers before
  storing, so recall returns the redacted text. The copy in the component
  tables is what you passed to `add`.
- `remove` and `deleteNamespace` delete both copies. Data that other clients
  wrote to the same project is kept.

## Changing the server or the token

The component treats the configured server and the principal of its token as
the one place where its memories live. It cannot see which principal a token
belongs to, and the server gives the same answer for a record it forgot and a
record it never held.

- **A new token for the same principal** changes nothing for the stored
  memories. Keep the principal's `id` in `workspaces.json`, replace its
  `tokenSha256` with the new digest, and set `AGENTMEMORY_WORKSPACE_TOKEN` to
  the new token. A principal has one digest, so the server answers 401 between
  those two steps. A memory added in that gap becomes `failed`, and a delete
  stays in `deletionStatus`. Call `retry` and `retryDeletes` afterwards.
- **The same server under a new address** changes nothing either. Set
  `AGENTMEMORY_URL` to the new origin.
- **Another server, an empty data directory or another principal** does not
  hold the records of the existing documents. Recall no longer finds them, and
  a `remove` then deletes only the component's copy, because the new place
  answers that it holds no such record. A delete of a memory whose save got no
  answer sends that save again to learn the record's ID, so after the switch
  it would send the text to the new place.

  Before such a switch, stop adding memories. Then call `deleteNamespace` for
  each namespace and wait until `deletionStatus` reports `idle`, or forget the
  records on the old server yourself. If you keep the documents, make sure
  that none is `pending` or `failed` and that `deletionStatus` reports `idle`
  for every namespace before you change the variables.

When the URL and the token both change, a request between the two updates
would carry one token to the other server, and searches keep running while you
change them. Take the token away first, so the component sends nothing in
between. Each step runs only if the one before it succeeded, so the URL never
changes while the old token is still set:

```sh
: "${NEW_TOKEN:?Set the new workspace token first}" &&
  npx convex env remove AGENTMEMORY_WORKSPACE_TOKEN &&
  npx convex env set AGENTMEMORY_URL https://new-memory.example.com &&
  printf '%s' "$NEW_TOKEN" | npx convex env set AGENTMEMORY_WORKSPACE_TOKEN
```

Without a token, a memory added in between becomes `failed`, a delete stays in
`deletionStatus`, and recall reports the missing setting. Call `retry` and
`retryDeletes` afterwards. If a token did reach a server that should not have
it, replace that token's digest in `workspaces.json`.

## Testing with convex-test

```ts
import { convexTest } from "convex-test";
import agentmemoryTest, { fakeAgentMemory } from "@agentmemory/convex/test";

const t = convexTest(schema, modules);
agentmemoryTest.register(t, "agentmemory");

const server = fakeAgentMemory();
vi.stubGlobal("fetch", server.fetch);
vi.stubEnv("AGENTMEMORY_URL", server.url);
vi.stubEnv("AGENTMEMORY_WORKSPACE_TOKEN", server.token);
```

`fakeAgentMemory` answers like the workspace endpoint for save, search, get and
forget. Search is a plain word match that follows `limit`, `session`, `from`,
`until`, `exclude`, `groupBy` and `expand`: a match also brings the passages
next to it in its session. It ignores `ranking`.
`fakeAgentMemory({ principals: { [token]: "bob" } })` adds members of a team
who write with a token of their own. `server.failNext(503, "network")` makes
the next requests fail, and
`server.requests` lists what was sent. `"unreadable"` lets the server handle a
request and loses its answer. Use fake timers and
`t.finishAllScheduledFunctions(vi.runAllTimers)` to run the background sends.

<!-- END: Include on https://convex.dev/components -->

## Development

From `integrations/convex`, run the
[example](https://github.com/rohitg00/agentmemory/tree/main/integrations/convex/example)
and component tests locally. The generated bindings are checked in.

```sh
npm install --legacy-peer-deps
npm run demo
npm run typecheck
npm test
```

To regenerate bindings after changing the component API, configure a
[local deployment](https://github.com/rohitg00/agentmemory/tree/main/integrations/convex/example#try-a-real-server)
and run `npm run build:clean`.

To try local changes in another app, run `npm pack` in `integrations/convex`
and `npm install <path-to-tarball>` in the app using the generated `.tgz` file.

To run the component against a real server, point it at one whose
`workspaces.json` holds the token:

```sh
AGENTMEMORY_URL=http://127.0.0.1:3111 AGENTMEMORY_WORKSPACE_TOKEN=... npm run test:live
```

The live tests save into a namespace of their own and forget everything at the
end. One test saves to a team named `not-granted` and expects the server to
refuse, so the token must have no grant for that team.

## License

Apache-2.0
