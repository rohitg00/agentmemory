# Remember a preference with Convex

A user tells your scheduling agent they prefer short meetings before 10am.
In a later session the agent asks about meetings. It gets back the original
message and a citation it can show the user.

```text
Remember   Prefers short meetings before 10am
Delivery   pending -> saved
Recall     When do I prefer meetings?
Passage    Prefers short meetings before 10am
Source     evt_convex:000000000000000000010001memories (session thread_7, message 0)
```

## Run the demo

With Git and Node.js 22.12+ or 24, copy this block into a terminal.
It checks out just the component and runs the example locally. No Convex
account, server, model or API key required.

```sh
git clone --depth 1 --filter=blob:none --sparse https://github.com/rohitg00/agentmemory.git
cd agentmemory
git sparse-checkout set integrations/convex
cd integrations/convex
npm install --legacy-peer-deps
npm run demo
```

Already in the repo? Start at `cd integrations/convex`. Run npm commands
there, one level above this README.

The [demo](./demo.test.ts) runs the [Convex functions](./convex/example.ts)
with `convex-test` and an in-memory AgentMemory test server. It checks that
the queued write reaches the server and the citation points to that record.
Each run starts empty. Change `content` and `query` in the demo and run it
again. Use a shared word like `meetings` since the test server matches words.

## Add it to your app

Install `@agentmemory/convex` in your own Convex app and
[register the component](./convex/convex.config.ts). The example exports
internal functions so you can pass a namespace from the CLI. For a public
function, [derive the namespace from the signed-in user](../README.md#usage)
on the server.

| When | Convex function | What your app gets |
| --- | --- | --- |
| The user sends a message | Mutation with `memory.add` | A document ID in the same transaction |
| The UI watches delivery | Query with `memory.list` | A reactive status of `pending`, `saved` or `failed` |
| The next session starts | Action with `memory.search` | Passages with their source IDs and message positions |
| The agent prepares a reply | Action with `memory.context` | A system message with the recalled text, or `null` |

[Installation and credentials](../README.md#before-you-start) ·
[Convex Agent example](../README.md#give-an-llm-the-memories) ·
[API reference](../README.md#api)

## Try a real server

Use the checkout you prepared in [Run the demo](#run-the-demo) and a test
workspace. You need an AgentMemory server and a
[workspace token](../README.md#before-you-start). The commands
below use a local server on port 3111. Substitute its actual REST origin if
different. A cloud Convex deployment needs a reachable HTTPS origin.

**Terminal 1** · From `integrations/convex`, keep the
[local Convex backend](https://docs.convex.dev/cli/local-deployments) running.
Check that the CLI reports a local deployment before setting any credentials.

```sh
npm run build
CONVEX_AGENT_MODE=anonymous npx convex dev
```

**Terminal 2** · From the same directory, use the shell where you created
`TOKEN`. Use the workspace token itself, never its digest or the admin secret.

```sh
: "${TOKEN:?Set the workspace token first}" &&
  npx convex env set AGENTMEMORY_URL http://127.0.0.1:3111 &&
  printf '%s' "$TOKEN" | npx convex env set AGENTMEMORY_WORKSPACE_TOKEN &&
  npx convex run example:check '{"namespace":"demo"}'
```

Once the check returns `ok: true`, save the message. Keep the returned
document ID for cleanup. Watch delivery until that document says `saved`,
then press Ctrl+C to stop watching. If it says `failed`, check the row's
`error` and [troubleshoot delivery](../README.md#how-it-handles-failure).

```sh
npx convex run example:remember '{"namespace":"demo","session":"thread_7","content":"Prefers short meetings before 10am"}'
npx convex run example:list '{"namespace":"demo"}' --watch
```

```sh
npx convex run example:recall '{"namespace":"demo","query":"When do I prefer meetings?"}'
npx convex run example:context '{"namespace":"demo","query":"meetings"}'
```

In `results[0]`, compare `sourceId` with the saved row's `remoteId`.
The `documentId` should match the ID from `remember`. The second command
shows what you can pass to a model without making a model call.

**Clean up** · Replace `YOUR_DOCUMENT_ID` with that Convex document ID.
This removes only the example message.

```sh
npx convex run example:forget '{"namespace":"demo","documentId":"YOUR_DOCUMENT_ID"}'
npx convex run example:deletionStatus '{"namespace":"demo"}'
```

Wait for `state: "idle"` with zero pending and failed deletes.
Then remove the example credentials and stop Terminal 1 with Ctrl+C.

```sh
npx convex env remove AGENTMEMORY_WORKSPACE_TOKEN
npx convex env remove AGENTMEMORY_URL
```
