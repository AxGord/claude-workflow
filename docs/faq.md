---
title: FAQ
description: Troubleshooting
---

# FAQ and troubleshooting

## Where does the engine keep its state?

Session JSON files live in `~/.claude/workflow-state/` (`STATE_DIR`); the foreground output and exit codes of `exec` states are under its `exec/` directory. See [Configuration](/getting-started#configuration).

## What does an uninstall leave behind?

`~/.claude/workflow-state/` and `~/.claude/workflow-pool/`; the bundled skills go with the plugin. Run `wf-skills remove` before `/plugin uninstall`: it removes the unedited skill copies an older release left in `~/.claude/skills/`, and with `--state` the two state directories. See [Concepts](/concepts#updating-and-removing-the-skills).

## The dashboard does not open

It binds `127.0.0.1:3100` by default (`DASHBOARD_HOST`, `DASHBOARD_PORT`). Another process on that port, or a second Claude Code instance, may hold it; set `DASHBOARD_PORT` and restart Claude Code. The page is described in [Dashboard and plan pane](/dashboard).

## Claude Code restarted: is my session lost?

No. Sessions are suspended when Claude Code exits and `claude --resume` continues them, sub-agents included; an `exec` that was running keeps running and is taken over. A session nobody resumed for `WF_SUSPENDED_TTL_DAYS` (7) days is abandoned. See [Restart: suspend and resume](/action-states#restart-suspend-and-resume).

## A session seems stuck

Give a state a `stale_after` so a stall is reported, and look at the session in the dashboard. See [Stall detection](/action-states#stall-detection-—-stale-after).

## A worker shows as a separate top-level row in Claude Code's agent panel

Two behaviours look alike and are not the same. Read them apart.

### The panel's drawing (cosmetic)

In Claude Code's agent panel, a background worker still running about 30 s after its spawner (usually the driver) has finished its run and its own background work is drawn as a separate top-level row. Its `parentAgentId` still names the spawner. No resume causes it, and who resumes does not matter. A spawner that is still running, or still holds its own background shell, keeps the worker nested. Seen on Claude Code 2.1.331; filed upstream as [anthropics/claude-code#112440](https://github.com/anthropics/claude-code/issues/112440).

A top-level worker with no coordinator after its driver ended is normal. It is not a runaway and not lost.

- Who owns it: `status` of the task session (LINKED AGENTS, with the role), `sessions` (`[agent ...]` on each row), the dashboard, or the agent's `meta.json` in the conversation's subagents directory (`parentAgentId`).
- Its health is the session's state and the STALE line, never its panel row.

### Where its report goes (routing)

While its last spawner or resumer is live, Claude Code sends a nested background agent's report there. After that, delivery was seen both ways and the split is not counted:

- to the main conversation, on 2.1.331 live runs and on real runs on 2.1.318 to 2.1.325;
- to the driver, on a 2.1.327 scratch run.

The engine works whichever way it goes. Only the `tasks` driver is woken. A worker or reviewer line that reached the dispatcher is relayed to its driver. The delivery key moves a session without the notification. The parent's answer goes through `parent_answer`. A driver that ended WAITING, or "without delivering a report", is not gone: see [the dispatcher](/queue).

## A heavy command ran outside the pool

The pool gate only wraps the commands a project marks heavy in `.claude/workflows/pool-gate.yaml`. See [Pool gate](/action-states#pool-gate-—-agents-heavy-bash-commands-through-the-pool).

## I edited a workflow and a running session did not change

Definitions are frozen at session start (snapshot isolation); hot-reload affects new sessions only. A file that fails to reload is not applied: `list` shows it under `BROKEN (did not load)` with the reason, and when a bundled template fails to reload (e.g. this server is too old to read it) the previous bundled set keeps serving until Claude Code restarts. See [Workflow YAML](/workflow-yaml).

## Claude Code refused a write to `trusted-workflows.json` or `~/.claude/workflows/`

An agent tried to change the exec-consent record, the global workflows directory, or a YAML or
legacy settings JSON file in that directory.

Other files there, a native `.js` workflow for one, pass without this question. A workflow there runs its `exec` states without a consent step, so the plugin's PreToolUse hook (`hooks/trust-write-gate.mjs`) refuses an agent's write there. The reason tells the agent to edit a file that only mentions the path with the Edit or Write tool.

Set `trust_gate: ask` in `.claude/workflows/settings.yaml` to be asked instead (confirm only what you asked for). Approve a project yourself with `<plugin dir>/scripts/wf-trust <project>` in a terminal (the question prints that path). What the guard covers and does not: [Trusting project workflows](/getting-started#what-consent-does-and-does-not-protect-against).

## Claude Code refused a `git` command that would lose or take changes

`restore`, `checkout`, `reset --hard`, `clean` or `stash drop` would have discarded work that stands nowhere else.
Or `add -A` / `commit -a` would have taken changes that were there before the session.

The refusal names the files and the way out: save first, or add your files by name.
`git_tree_gate: off` in `.claude/workflows/settings.yaml` turns the guard off.
Details: [Uncommitted work guard](/getting-started#uncommitted-work-guard).

## Claude Code refused a command whose `cd` would fail

The directory of the `cd` does not exist, and the command goes on after it, so the rest would run in the start directory. Fix the path, create the directory first, or write `cd <dir> || exit 1`.

`cd_chain_gate: warn` or `off` in `.claude/workflows/settings.yaml` changes the answer. Details: [Failed `cd` guard](/getting-started#failed-cd-guard).

## Claude Code refused a new memory file with a list of seven rows

The project set `memory_write_gate` in `.claude/workflows/settings.yaml`, and the agent created a new file under `~/.claude/projects/*/memory/` with no `why-memory:` line in its frontmatter. The agent writes the file again with `why-memory: 7 <why no row 1-6 fits>`, or places the knowledge in a row that fits. Delete the key to turn the gate off. Details and limits: [Memory write gate](/getting-started#memory-write-gate-opt-in).

## Claude Code refused an Agent spawn naming `agents.max_live`

The project set `agents.max_live` in `.claude/workflows/settings.yaml`, and that many agents of the session are already live. Wait for a running agent to finish, then spawn the rest in the next wave. Raise or delete the key to lift the cap. Details: [Agent cap](/getting-started#agent-cap-opt-in).

## A project install from a git URL does not run

`build/` is gitignored, so a git-sourced plugin has no compiled MCP server. Install from this repository's marketplace (`/plugin marketplace add AxGord/claude-workflow`), npm or a local checkout; see [Getting started](/getting-started#install-channels).
