---
title: Hooks
description: Claude Code plugin hooks for subagent hand-back and turn state
---

# Hooks

## Turn state

The `UserPromptSubmit`, `Stop` and `StopFailure` hooks run `hooks/workflow-turn.sh`, which records `running` or `ended` for the conversation in `$STATE_DIR/turn-state-<conversation>`. A resume [pickup](/action-states#restart-suspend-and-resume) starts its wake turn only for a conversation whose last turn did not end, or whose root still has work running. Records older than 30 days are removed at SessionStart. Restart Claude Code to load the hooks.

## Subagent stop gate

The plugin's `SubagentStop` hook asks a subagent to finish its running background shells before handing back. If it finds one, the hook exits 2 and tells the agent which shells to await in a foreground call or stop with `TaskStop`. The hook also runs for agents spawned in the background.

Claude Code includes every task in the session in `background_tasks`. The hook matches running shell IDs to `toolUseResult.backgroundTaskId` on Bash results in the agent's own transcript. This covers commands that printed output before Claude Code moved them to the background at timeout.

For transcripts without the structured ID, the hook recognizes Bash results that begin with an explicit background start or timeout notice. Foreign tasks, stopped shells, and retries with `stop_hook_active: true` pass.

A passing stop releases the slot under the optional [agent cap](/getting-started#agent-cap-opt-in). Use [`wf-orphans`](/getting-started) for detached worktree processes outside Claude Code's task tracking. Restart Claude Code to load the hook.
