# agentmemory for Rex

Memory actions for [Rex](https://www.superlogical.com/rex), the terminal multiplexer. Search what your coding agents learned, paste it into the agent in front of you, save a decision, or continue one agent's session in another, all from Rex's command palette.

## Install

Start agentmemory, connect the agents you run in Rex, then connect Rex:

```bash
npx -y @agentmemory/agentmemory@latest
agentmemory connect claude-code
agentmemory connect rex
rex config reload
```

Press <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> and type `agentmemory`. To check the connection from a Rex terminal, run `rex do agentmemory_status --json`.

`agentmemory connect rex` copies the [`agentmemory`](agentmemory/) folder beside Rex's `init.lua` and adds a few lines to `init.lua` that load it. It backs up your file first, and follows a symlink to your dotfiles. To install by hand, copy the folder yourself and add:

```lua
require("agentmemory").setup()
```

## Actions

| Command palette | `rex do` name | What it does |
|---|---|---|
| agentmemory: Search Memories… | `agentmemory_search` | Lists the project's latest memories. Type to filter the list, or choose **Search agentmemory** to search everything for what you typed. Pick a memory to paste it into the pane or read it. |
| agentmemory: Save Memory… | `agentmemory_save` | Saves what you type to the project, for every connected agent to recall. |
| agentmemory: Continue Session in Another Agent… | `agentmemory_continue` | Pick a recorded session and an agent. The agent opens beside the pane, reads that session from agentmemory, and says what is done and what is open. |
| agentmemory: Open Viewer | `agentmemory_viewer` | Opens the agentmemory viewer in the browser. |
| agentmemory: Status | `agentmemory_status` | Shows the server's version and the memory counts. |

Pasting puts the memory on one line, removes control characters and never presses Return, so you decide whether to send it.

Memories you save from Rex show in the agentmemory viewer next to the ones your agents save:

![The viewer's Memories page with seven memories of a sample storefront project](images/memories.png)

**Continue Session** opens the agent you pick beside the pane. Here Claude Code reports what a recorded session finished, what is open, and a rule that conflicts with an earlier session:

![Claude Code in a Rex pane listing finished and open work from a recorded session](images/handoff.png)

Every action also takes its answers as arguments, for scripts and agents:

```bash
rex do agentmemory_search query="refresh token" --json
rex do agentmemory_save text="Tests run with npm test"
rex do agentmemory_continue session=SESSION_ID agent=codex
```

## Run a team of agents

Rex's own skill teaches an agent to open panes and start other agents in them. The [`rex-team`](skills/rex-team/SKILL.md) skill adds agentmemory to that, so the panes share work instead of only a screen:

- Each plan is an agentmemory action with a check command. An action that needs another one stays blocked until that one is done.
- Each worker claims its action, recalls what earlier workers saved, and reports its result as a message to the lead agent.
- The lead waits with `rex wait`, which uses no tokens, then runs the check itself and commits.

![The viewer's Actions page with two plans done, one active and one blocked](images/actions.png)

```bash
rex skill setup
npx skills add https://github.com/rohitg00/agentmemory/tree/main/integrations/rex/skills/rex-team
```

Then, in an agent running in Rex:

> Use the rex-team skill to run the plans in the plans directory. Use `claude -p` for the workers.

A small model can implement a clear plan. Spend the strong one on writing the plans and reviewing the result.

## Options

Put options in the `setup()` call in `init.lua`. Connecting again updates the plugin and keeps your options.

```lua
agentmemory.setup({
  keys = { search = "ctrl+cmd+m", save = "ctrl+cmd+s" },
})
```

| Option | Default | Purpose |
|---|---|---|
| `keys` | none | Keys for `search`, `save`, `continue`, `viewer` and `status` |
| `url` | `AGENTMEMORY_URL`, then `http://localhost:3111` | The agentmemory server |
| `secret_file` | none | A file that holds the server's secret, for a remote server |
| `viewer_url` | `http://localhost:3113` | The viewer |
| `agents` | the ones installed | Agents to offer, each `{ name = "claude", title = "Claude Code", command = { "claude", "--model", "opus" } }`. The prompt is added as the last argument. |

## Project scope and security

The project is the one agentmemory's hooks use: the Git repository of the folder the pane's program works in, shared by its worktrees. `AGENTMEMORY_PROJECT_NAME` overrides it.

Rex for Mac runs these actions on your Mac, even for a session on a remote host. There the actions use your Mac's server and all projects, because they can't look at the remote folder. Continuing a session works only in local sessions.

The plugin sends requests with `curl`, only to the server URL, and passes the secret and the memory on curl's standard input so they don't show in the process list. It reads the secret from `AGENTMEMORY_SECRET`, then `~/.agentmemory/.env`, then `~/.agentmemory/secret`. The two files are read only for a loopback server. A server on another machine must use HTTPS.

## Remove

Delete the `agentmemory` folder beside `init.lua` and the lines between `-- >>> agentmemory >>>` and `-- <<< agentmemory <<<`, then run `rex config reload`.

## Develop

Run the tests with Rex's own Lua from a Rex terminal:

```bash
rex do integrations/rex/test.lua dir="$PWD/integrations/rex"
```
