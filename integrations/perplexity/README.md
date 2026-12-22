# AgentMemory for Perplexity

Use your AgentMemory server from Perplexity Computer and the Perplexity CLI. A decision can be recalled in a Perplexity task and in your coding agents when both sides use the same store and the same project. A workspace connection also needs the same team. See [Share decisions with your coding agents](#share-decisions-with-your-coding-agents).

This folder is a Perplexity plugin. It holds one skill, `project-memory`. The memory tools come from a connector that you add yourself, because its address is your own server.

## What you need

Perplexity connects only to MCP servers at an `https://` address. It does not start local servers, so a server that listens on `localhost` is out of reach. See [Local and Remote MCPs for Perplexity](https://www.perplexity.ai/help-center/en/articles/11502712-local-and-remote-mcps-for-perplexity).

1. An AgentMemory server that Perplexity can reach over HTTPS. The [deploy templates](../../deploy/README.md) cover Fly.io, Railway, Render and Coolify.
2. A bearer token for Perplexity. Choose one:

   | Connection | MCP server URL | Token | Tools |
   | --- | --- | --- | --- |
   | Team scope (recommended) | `https://<your-host>/agentmemory/workspace/mcp` | A [workspace token](../../docs/workspaces.md#provision-a-client) made for Perplexity | `workspace_*` tools: team records and jobs within your grants, and the private records and jobs of the token's principal |
   | Your whole personal memory | `https://<your-host>/agentmemory/mcp` | The server secret (`AGENTMEMORY_SECRET`) | All personal `memory_*` tools, including delete and export |

   Use the workspace token. Perplexity runs in the cloud and reads web pages in the same task, and a page can try to steer the agent. With the server secret, that reaches delete and export of everything the server holds.

   A grant covers every project in its team, because the caller names the project on each call. Give Perplexity a team of its own, or a team that holds only what it may read, and grant `read` alone unless it must save.

   A grant limits the team scope only. The token stands for one principal in `workspaces.json`, and that principal also has a private scope that needs no grant: its own records and its own job queue. With `read` alone on a team, Perplexity can still save, export and forget private records, and schedule, steer and cancel private jobs. The private scope holds only what this principal saved and queued, and it stays with the principal when you rotate the token. No team's records or jobs outside the grant are in reach, and no other principal's. AgentMemory stores a job and never runs it. A private job does something only when a worker that connects as the same principal claims it. A team job is different: any worker with `run` on that team can claim it, so grant Perplexity `schedule` on a team only if its jobs should reach that team's workers. Do not count on a read-only grant to stop every write.
3. A Perplexity plan with custom connectors. In an organization, an administrator must turn on **Allow members to add custom connectors**.

What a tool returns leaves your server and goes to Perplexity. Keep the memory viewer private, and never put the token in a prompt.

## 1. Add the connector

From the [Perplexity CLI](https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors#h_add_from_the_perplexity_cli):

```bash
perplexity computer connectors create agentmemory \
  --url https://<your-host>/agentmemory/workspace/mcp \
  --auth api-key
```

The CLI asks for the key without showing it. Paste the token. Perplexity's documentation says that the CLI sends the key as a bearer token, which is what AgentMemory expects.

On the web: open **Plugins**, then **Add custom**, then **Add MCP connector**, and choose **Remote**. Enter the name and the MCP server URL. Under **Advanced**, set **Authentication** to **API Key** and **Transport** to **Streamable HTTP**. Select **Add as plugin**.

AgentMemory needs no custom request header and no OAuth. If your firewall allows only known addresses, allow the ones in [Perplexity's IP list](https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors#h_ip_allowlisting).

## 2. Import the skill

1. Open **Plugins**, then **Add custom**, then **Import plugin from GitHub**.
2. Paste the address of this folder:

   ```text
   https://github.com/rohitg00/agentmemory/tree/main/integrations/perplexity
   ```

3. Check that the plugin page lists the `project-memory` skill.

The plugin lists no connector on purpose. Perplexity skips a server address that is not filled in, and yours is different from everyone else's.

## 3. Try it

Ask for something the memory holds, and name the connector:

```text
Using agentmemory, what did team atlas decide about the billing retry limit in the payments project?
```

## Share decisions with your coding agents

Workspace memory and personal memory are separate stores. A coding agent on the usual personal connection does not see what Perplexity saves through the workspace connection, and Perplexity does not see that agent's personal memories. Both sides can connect and save without an error and still never see each other's records.

For shared recall, both sides must use the same store and the same project. On the workspace connection they also need the same team:

- With the workspace connection, give the coding agent a principal of its own, with its own token and a grant on the same team, and have it save a team copy of each decision to share. Agree on the team and project names before the first save. A save without a team goes to the private records of the principal behind the token. No other principal can read them, and the same principal still can after its token is rotated. See [Connect an MCP client](../../docs/workspaces.md#connect-an-mcp-client).
- With the personal connection, both sides already use the personal store, which has no teams. Agree on the project name, and use the same one on both. The skill saves under the agent ID `perplexity` unless you name another, so its decisions are not recorded as your server's own agent. If the server runs with `AGENTMEMORY_AGENT_SCOPE=isolated`, the project is not enough: a recall also filters by agent, and a decision that another agent saved is left out. The skill recalls with `agentId: "*"`, which reads across agents, unless you name one agent. Have the coding agent recall with `agentId: "*"` too, or with `agentId: "perplexity"` for what Perplexity saved. See [Recall](../../docs/recall.md).

## Check your server first

Run this from any machine before you add the connector. It asks the server for its tool list the way an MCP client does.

```bash
curl -sS https://<your-host>/agentmemory/workspace/mcp \
  -H "Authorization: Bearer $AM_WORKSPACE_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A list of tools means the address and the token are right. `401` means the token is wrong for that address.

## Limits

- Nothing is captured automatically. Perplexity has no session hooks for a memory server, so the agent saves only when a task asks it to.
- Perplexity's cloud cannot reach a server on your own computer. Use a hosted server, or a tunnel that you protect yourself.
- The steps above follow Perplexity's help center as of December 2026. The connector form and the plugin import were not run against a live Perplexity account when this guide was written, so report what you find in an [issue](https://github.com/rohitg00/agentmemory/issues).
