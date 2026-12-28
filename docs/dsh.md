# DeepSeek Harness

Tested with DeepSeek Harness (`dsh`) 0.2.1-rc.2.

Start AgentMemory, then connect the MCP tools:

```bash
npx -y @agentmemory/agentmemory@latest
# In another terminal:
npx -y @agentmemory/agentmemory@latest connect dsh
```

The adapter writes the home-level `$DSH_HOME/cordis.patch.yml`, shared by all Harness profiles. `DSH_HOME` defaults to `~/.dsh`. Existing plugins are preserved. Use `--force` to refresh an existing AgentMemory entry after upgrading.

Setup also adds memory tool guidance to `$DSH_HOME/AGENTS.md`, preserving existing instructions. Harness loads it on the first request. Pass `--no-guidelines` to skip this file.

## Automatic capture

Install AgentMemory in a stable location, then enable its bundled native DSH plugin:

```bash
npm install -g @agentmemory/agentmemory
agentmemory connect dsh --with-hooks
```

Restart Harness after setup. The plugin captures user prompts, assistant replies, tool results and failures, permission prompts, and compaction summaries. It starts and ends memory sessions and supplies saved context as reference data before the first model request. Images and synthetic user messages are excluded from capture. Tool capture honors `AGENTMEMORY_CAPTURE_ALLOW`, `AGENTMEMORY_CAPTURE_DENY`, and `AGENTMEMORY_CAPTURE_OUTPUT_MAX` (8,000 characters by default). Failed observation deliveries use AgentMemory's bounded local capture spool and retry while Harness runs or when it next starts.

Harness tags each session with `agentId: "dsh"`. In the default shared mode, startup context can include recent Codex and other agent sessions from the same project. If the daemon uses `AGENTMEMORY_AGENT_SCOPE=isolated`, Harness recalls only sessions tagged `dsh` for that project. Retries follow the same rule. Older daemons filter both requests by `dsh`, so update the daemon and the plugin to share project history.

The patch points to `dist/integrations/dsh.mjs` inside your AgentMemory installation. Keep that installation available; after upgrading or moving it, run `agentmemory connect dsh --with-hooks` to repair the path while preserving custom MCP settings, other plugins and operation placement.

If setup detects the old Claude Code bridge, it asks you to run `agentmemory connect dsh --with-hooks --force` to replace it with the native plugin. This also refreshes the AgentMemory MCP entry; existing hook manifest files are left untouched. No separate DSH plugin package is required.

## Custom server and authentication

Set `AGENTMEMORY_URL` and, when needed, `AGENTMEMORY_SECRET` in the environment that launches Harness. The MCP entry evaluates these variables at Harness startup through its `!!js` configuration syntax. Credentials are not copied into the patch file.

For a custom local port, set `AGENTMEMORY_URL` in `~/.agentmemory/.env` or the file selected by `AGENTMEMORY_ENV_FILE`. Native capture and MCP check the host environment first, then the file, then `http://localhost:3111`. They discover only loopback URLs. Set `AGENTMEMORY_CREDENTIAL_MODE=explicit` to skip local discovery.

For a nondefault URL discovered in an env file, put the matching credential in that file. A local Compose daemon at `http://127.0.0.1:<port>` can also use the generated `~/.agentmemory/secret` when the client verifies its running instance. The client checks `~/.agentmemory/engine-state.json` and the platform data directory for a named `--instance` on its standard port. For a named instance with a custom port or data directory, specify the credential explicitly.

To use a host credential on a custom port, explicitly set the URL in the host. For remote servers, set the HTTPS URL and its matching `AGENTMEMORY_SECRET` explicitly in the host.

End active sessions before switching daemons, then restart Harness. New captures and recovery copies stay in a queue for the original URL, including scheme, host, port and base path. With that URL selected, run `agentmemory capture` to inspect the queue or `agentmemory capture --drain` to retry pending captures. Harness leaves older shared queues untouched because they lack the original endpoint. Verify the intended backend before draining an older queue.

If you lower `AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES`, an existing capture can reuse its own space during replay. While the queue exceeds the new budget, Harness warns and drops new offline captures. The old recovery copy may be the only surviving record after a crash. Waiting offline cannot confirm that the daemon saved it.

Reconnect to the original daemon and run `agentmemory capture --drain`. Wait for the full recovery window before running the command again. To find that window, run `agentmemory capture --json` and add one second for rounding to `server.capture.durability.durableAfterMs` (in milliseconds). For example, if the daemon reports 3,500 ms, wait five seconds. With new captures paused, repeat the drain until the queue shows zero waiting and the `retained for recovery` line disappears.

For queues tied to a specific URL, you can also leave Harness running and connected through its next automatic drain. If the daemon restarts, those queues replay with the original event IDs for deduplication. Older shared queues release copies only when the original daemon confirms them. If that daemon is gone, verify the intended destination before migrating the queue.

If you need offline capacity before reconnecting, raise the limit and restart Harness. Leave room for the protected copy and the new captures. Finish recovery before downgrading. Older clients ignore protected files and omit them from their byte counts. Use an updated client to finish recovery if you already downgraded.

Ask the agent to save a distinct test fact and recall it in a new session. With hooks enabled, also confirm the session and prompt appear in the AgentMemory viewer. Successful MCP calls alone do not verify automatic capture.
