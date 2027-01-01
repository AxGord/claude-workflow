---
title: Hooks
description: Claude Code plugin hooks for subagent hand-back, driver reports and turn state
---

# Hooks

## How a hook runs

Every hook is a node script in `hooks/` (`<name>.mjs`, with `hook-lib.mjs` beside it). `hooks/hooks.json` runs each as `node -e "<loader>" <name>`. The command has no shell syntax, so it runs the same under `sh` (macOS, Linux), Git Bash or PowerShell (Windows) and `cmd.exe`. No `sh`, `bash` or `jq` is needed.

The loader finds the script through `CLAUDE_PLUGIN_ROOT`, which Claude Code sets for a plugin hook. A script missing from the installed plugin passes quietly. A gate that cannot run (no build, or it fails) lets the call pass with one stderr line. Restart Claude Code after an upgrade to load the hooks.

Claude Code also substitutes `${CLAUDE_PLUGIN_ROOT}` inline in a hook command; on Windows that path keeps backslashes under PowerShell. The loader reads the variable instead, so no shell re-parses a path. SessionStart and SessionEnd key their markers and sessions by the Claude Code process: they skip a shell left between it and node (Git Bash, PowerShell, cmd.exe).

`WF_OWNER_PID` names that process for a hook run on its behalf. A Claude Code found among the hook's own parents before that pid is its own owner: one named `claude`, or the one `CLAUDE_PID` names.

`WF_STAGE_SESSION` marks a stage that `wf-codex` runs on [a second Claude account](/queue#a-stage-on-a-second-claude-account-account-on-a-claude-row). The hooks that announce, suspend or record a session (`workflow-start`, `workflow-cleanup`, `workflow-turn`, `workflow-limit-stop`) do nothing in it. The gates on its tool calls stay.

In auto mode the pool gate rewrites a heavy command only when it can attach an allow (RTK's verdict). Otherwise the command runs as is, outside the pool, with one stderr line: auto mode refuses a rewrite without an allow.

## Driver report gate

A `PreToolUse` hook on `SendMessage` refuses a task driver's (`workflow:driver`) message to the agent that spawned it, and names `SubagentHandback` as the way. Such a message resumes the dispatcher one level deeper, so its next driver gets no Agent tool ([depth](/queue#a-dispatcher-too-deep)).

- A `WAITING` line passes. So does any other recipient: a worker, `main`, or a replacement dispatcher.
- The spawner is `parentAgentId` in the harness's `agent-<id>.meta.json` beside the session transcript. A call whose record cannot be read passes.
- A driver agent type of your own (`driver.agent_type`) is not covered.

## Turn state

The `UserPromptSubmit`, `Stop` and `StopFailure` hooks run `hooks/workflow-turn.mjs`, which records `running` or `ended` for the conversation in `$STATE_DIR/turn-state-<conversation>`. A resume [pickup](/action-states#restart-suspend-and-resume) starts its wake turn only for a conversation whose last turn did not end, or whose root still has work running. A turn that ends after that wake was submitted also marks it delivered. Records older than 30 days are removed at SessionStart. Restart Claude Code to load the hooks.

On a cloud machine (`CLAUDE_CODE_REMOTE=true`) the `UserPromptSubmit` hook also looks for the line a [cloud window](queue.md#cloud-window) puts at the end of a brief, and records the run it names in `$STATE_DIR/cloud-run`. Only an engine with that record tells its step on the status branch.

There the same hook also takes the answer to a [question of the run](queue.md#cloud-window) out of the message that brings it. It checks the answer against the question that stands, records it on the workflow session, and prints whether it did beside the message.

## Subagent stop gate

The plugin's `SubagentStop` hook asks a subagent to finish its running background shells before handing back. If it finds one, the hook exits 2 and tells the agent which shells to await in a foreground call or stop with `TaskStop`. The hook also runs for agents spawned in the background.

Claude Code includes every task in the session in `background_tasks`. The hook matches running shell IDs to `toolUseResult.backgroundTaskId` on Bash results in the agent's own transcript. This covers commands that printed output before Claude Code moved them to the background at timeout.

For transcripts without the structured ID, the hook recognizes Bash results that begin with an explicit background start or timeout notice. Foreign tasks, stopped shells, and retries with `stop_hook_active: true` pass.

The same hook holds a [dispatcher agent](/queue) to answering the main conversation by `SendMessage`, because its plain text never reaches it. It refuses a stop when all of these hold:

- The agent is `workflow:dispatcher`, or its last text carries a `DISPATCHING session=` line.
- Main asked something in this turn: a `?`, "question:", "tell me", "report back" or "reply in/with". Quoted words and workflow wakes do not count.
- No `SendMessage` to main succeeded since.
- The last text holds more than the `DISPATCHING` or `WAITING FOR LINK` line.

The hook also refuses a linked dispatcher agent's stop, once per stop, while a task's parent answer is unrelayed, or at `dispatch` while an admitted line has no task session or driver. The message names the missing calls. A `WAITING FOR LINK` turn passes.

A passing stop releases the slot under the optional [agent cap](/getting-started#agent-cap-opt-in). Use [`wf-orphans`](/getting-started) for detached worktree processes outside Claude Code's task tracking. Restart Claude Code to load the hook.
