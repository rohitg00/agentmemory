---
name: rex-team
description: Runs several coding agents in Rex panes and coordinates them through AgentMemory actions, so finished work is recorded instead of read off the screen. Use when the user wants plans or tasks worked on in parallel in Rex, or asks to orchestrate agents in panes.
argument-hint: "[plans directory or task list]"
user-invocable: true
---

## Quick start

For a plan in `plans/002.md` of the `calc` project, record the work, then give it to a worker beside you:

```text
memory_action_create {"title":"Plan 002: add multiply","description":"plans/002.md. Check: npm test","project":"calc","agentId":"lead"}
```

```sh
git worktree add ../calc-002 -b plan-002
rex split -b "$REX_BLOCK" --split=right --label plan-002 --focus=false --keep-open --json -c "$PWD/../calc-002" -- claude -p "$worker_prompt"
rex wait BLOCK_ID --for 10m
```

## Why

A line printed on a worker's screen scrolls away and proves nothing. An action keeps its status and its dependencies, and a saved memory reaches workers that start later.

## Workflow

1. Check that `$REX_BLOCK` is set and that `memory_frontier` answers. Run `rex skill show` if you don't know the `rex` commands. Use the repository's folder name as the project. Its worktrees share it.
2. Read the plans. Create one action per plan, with the plan's path and its check command in the description. When a plan needs another's code or edits the same files, pass that action's ID in `requires`.
3. Ask which agent should do the work if the user hasn't said. Planning and review need a strong model. Passing work around, and implementing a clear plan, don't.
4. Call `memory_frontier` with the project. For each action that isn't started, add a Git worktree on its own branch, cut from the branch of the action it requires. Start the worker there in its one-shot mode, such as `claude -p`, `codex exec` or `opencode run`, with permission to edit files and run the check. Nobody is there to approve a request.
5. Put this in the worker's prompt, filled in:
   - Claim action ID with `memory_lease`, operation `acquire`, as agent NAME. Stop if someone else holds it.
   - Call `memory_recall` for the project. Do only the plan at PATH. Run CHECK. Don't commit.
   - Save what a later worker must know with `memory_save` in the project. Skip it if there is nothing.
   - Finish with `memory_action_update`, status `done`, and what changed plus the check output as `result`. If you can't finish, set `blocked` with the reason.
   - Send the same result with `memory_signal_send`, with `"to":"lead"` and `"type":"handoff"`. Without `to` it's a broadcast, which an unread-only read skips.
6. Wait with `rex wait BLOCK_ID --for 10m` instead of reading the screen in a loop. It returns when the worker exits.
7. Read the result with `memory_signal_read {"agentId":"lead","unreadOnly":"true"}`, then review the diff, run CHECK yourself in the worktree and commit it there. If there is no result, read the pane with `rex capture` and tell the user what stopped the worker.
8. Go back to step 4 until the frontier is empty. Report each branch, commit and check. Leave merging and removing worktrees to the user.

## Anti-patterns

WRONG: Ask each worker to print "plan complete" and capture its pane every 20 seconds.

RIGHT: Wait for the pane's program to exit, then read the worker's result and run the check.

WRONG: Finish with `memory_lease` release and expect dependent actions to open. Set the action to `done` with `memory_action_update`.

## Checklist

- Every action has a check command, and you ran it yourself before you committed the work.
- No two running workers share a worktree or a file.
- Panes opened without taking the user's focus.

## See also

- `recall`, `remember` and `handoff` in the AgentMemory skills, and the `rex` skill that Rex installs.
