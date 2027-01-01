<p align="center">
  <a href="https://axgord.github.io/claude-workflow/"><img src="docs/banner.png" alt="Claude Workflow" width="100%"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/claude-mcp-workflow"><img src="https://img.shields.io/npm/v/claude-mcp-workflow" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="License"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-7-3178c6" alt="TypeScript"></a>
  <a href="https://code.claude.com/docs/en/plugins"><img src="https://img.shields.io/badge/Claude_Code-Plugin-ff6600" alt="Claude Code Plugin"></a>
</p>

<p align="center">
  <img src="docs/media/scene.gif" alt="The live workflow map with the Claude Code window and its plan pane over it, replayed from real sessions" width="100%">
</p>

**Claude Workflow** is an independent, open-source (MIT) plugin for Claude Code that drives agents through
YAML-defined state machines. The engine tracks the state, enforces the guards and hands the agent one prompt
at a time; a web dashboard shows everything that runs. It is a plugin you install, not a feature of Claude Code,
and it is not affiliated with or endorsed by Anthropic. It has been public on GitHub and npm since 1 March 2026,
before Claude Code's built-in Workflow tool became available (v2.1.146, 20 May 2026) and was announced as
"dynamic workflows" (v2.1.154, 28 May 2026). The two work differently and their files coexist; see
[How this differs from Claude Code's built-in Workflow][vs].

Engine self-hosted lands report whether changed files require a Claude restart; see the
[engine use case](https://axgord.github.io/claude-workflow/use-case-engine). Its decision test uses
a scratch git history, so it also runs in a depth-one CI checkout.

The [subagent stop hook][hooks] prompts agents to await or stop their own running background shells before hand-back.
It also catches Bash commands that print output before Claude Code moves them to the background at timeout.
The bundled `apq` and `apq-write` skills (formerly `hxq` and `hxq-write`, after anyparse renamed
the Haxe query CLI) use test runner output or the shard aggregate for suite counts and omit removed
commands. The bundled templates, scripts and skill menu call `apq`; the language menu reports a Haxe
project as `(apq OK)`.
For `.hx`, `coding-skill-selector` loads `apq`, and `apq-write` after it on a route that edits or
creates files. A read-only route loads `apq-write` only when it comes to write.

The language menu discovers [tool read gates][tool-read-gate] such as `apq gate-hook`.
On Windows the gate starts a tool's npm `.cmd` shim, and names a tool it cannot launch.
Delegates can decide permissions or add context. The engine discards any answer that
rewrites a call and reports delegate failures, including stderr-only errors on exit zero.
A missing registered hook script passes quietly; refresh the installed plugin and restart
Claude Code to restore the gate, including for a same-version cache. See
[getting started](docs/getting-started.md).

A `sed` script Claude Code does not take for read-only (`sed -n '420,$p'`) on a file of a
`.claude` folder is refused with what runs instead, so an agent never waits on the
"sensitive file" question. See [`sed` on a `.claude` file](docs/getting-started.md#sed-on-a-claude-file).

## Why

- **Agents lose their step.** A long task drifts, a context is compacted, Claude Code restarts. The engine
  keeps the state, so the agent always gets the next prompt, not a guess.
- **Parallel builds choke the machine.** Four agents start a build each and the laptop stops answering.
  A machine-wide thread pool makes them queue.
- **No picture of what runs.** Sessions, branches and reviews are in flight and the only view is scrollback.
  A live map and a plan pane show them.

## Features

- **State machines in YAML** — raise `max_transitions` to resume capped sessions ([Workflow YAML][yaml])
- **Action states** — `exec` runs a command, `fetch` an HTTP request, routed by exit code ([Action states][action])
- **Thread pool** — jobs share a machine-wide budget and return threads with `wf-run --shrink N` ([Pool][pool])
- **Task queue** — worktrees, drivers, Codex chains and stalled picks recovered on queue writes ([Queue][queue])
- **Subagents** — driver, experimental dispatcher (off unless `WF_DISPATCHER`), recon, reviewer ([Agent types][agents])
- **23 bundled workflows**, **31 bundled skills** (15 default, 16 stack, plugin-served) ([Concepts][concepts])
- **Survives a restart** — resumes sessions; roots posted during delivery get a later turn ([Restart][restart])
- **Live dashboard** — Next ranks picks; queue errors appear immediately ([Dashboard][dashboard])

## Install

**Prerequisites:** Claude Code and Node.js 22 or newer. The plugin's hooks are node scripts: they need no `sh`,
`bash` or `jq`, so they run the same on macOS, Linux and Windows. An `exec` state's command runs through `sh`: on
Windows the `sh.exe` of the Git for Windows that Claude Code needs, found even when its `bin` is not on `PATH`.

```bash
/plugin marketplace add AxGord/claude-workflow
/plugin install workflow@claude-workflow
```

This repository as a marketplace gives the latest release, built: the plugin comes from the repository's
`release` branch, which holds `master` plus the compiled `build/`. A development checkout is not that tree: build it
yourself (details below). The `claude-community` catalog (`anthropics/claude-plugins-community`) may serve an older
version (its entry is pinned to 0.1.11, which has no `build/`, so the server does not start): do not install from
it until its pin is bumped.

The plugin serves its bundled skills itself, hidden from the skill list and loaded by name; nothing is copied into
`~/.claude/skills`, and a skill of yours of the same name loads instead. An older release did copy them: the first
session start removes those copies you never edited, once. To remove the plugin, run `wf-skills remove` first (it
deletes what an older release left in `~/.claude/skills`; your edited copies and `learned-*` skills stay), then
`/plugin uninstall workflow`.
[Concepts](https://axgord.github.io/claude-workflow/concepts#updating-and-removing-the-skills) lists what stays.

**Two ways to use it.** *One task:* with the CLAUDE.md snippet every conversation starts the `entry` workflow,
which picks a bundled one (`bug-fix`, `coding`, `new-feature`, ...) and hands the agent one prompt at a time; a
named one starts with `start({ workflow: "bug-fix" })` or by asking. *A queue:* for many tasks, a queue file
plus the `batch` workflow runs one task workflow per line, several at once, each under a driver agent in
its own worktree, rebased and landed as one commit. A
workflow of your own comes from asking the agent (it loads the bundled `wf-yaml-authoring` skill) or from
writing the YAML by hand. Step by step:
[Getting started](https://axgord.github.io/claude-workflow/getting-started), which also covers the other
install channels (this repository, npm, a local checkout, manual) and the CLAUDE.md snippet.

When `entry` waits at `run_project`, use its `modify` and `execute` instructions to run the selected
project workflow. Starting that workflow as a separate root is refused, even with `force`, so the
entry workflow can finish its remaining steps. Child starts remain available.

`entry` was called `master` before. The old name still works (`extends: master`, a project `master.yaml`,
a saved session) and logs a deprecation line; a later major release removes it. `start()` names a file
still using it, and refuses a name two files of one directory define.

## Quick start

Save this as `.claude/workflows/ship.yaml` in your project:

```yaml
name: ship
description: "Plan, do, test, finish"
initial: plan

states:
  plan:
    prompt: "List the steps for the task in two lines."
    transitions:
      go: do

  do:
    prompt: "Do the steps, then report what changed."
    transitions:
      done: test

  test:
    type: exec
    command: "npm test"
    on_success: finish
    on_error: do

  finish:
    terminal: true
    outcome: complete
```

Ask the agent to run it. It calls `start` with `workflow: "ship"` and gets the prompt of `plan`; each `transition`
call returns the next prompt. The `test` state runs by itself and routes on the exit code: a failure goes back to `do`.
Such states chain up to 20 a call; a longer chain answers where it stopped, and the next call continues it.
Open `http://localhost:3100` to watch the session and its graph.

Run `wf-validate --routes .claude/workflows` to catch failure routes that read keys an exec
writes only on success. Use `wf-validate --exec-state <file.yaml> <state> --fixture <file.json>`
to run one foreground exec with fixture values and fake scripts. Set `env.WF_PLUGIN_ROOT` in the
fixture to substitute helpers called through `$WF_PLUGIN_ROOT/scripts/`.
[Validator guide](https://axgord.github.io/claude-workflow/getting-started#wf-validate)

Workflow model tables declare each stage’s difficulty ranges. An optional stage can leave gaps.
A state whose stages all lack a range follows its `on_skip` route. At session start, project settings
can replace the ranges of a declared stage. Use `wf-validate --project <dir> <file.yaml>` to check a
workflow with that project’s overrides.

Project settings live in `.claude/workflows/settings.yaml` with an optional `settings.local.yaml`
layer. The global workflow directory can contain workflows with either filename. Codex default
and per-stage bands use the same range keys and cover difficulties 1–10. A settings error refuses
a new session's start; a running session goes on and its next reply carries one warning. Codex rows and band
entries can set `service_tier` (for example, `priority`). In the default `claude` mode, a tiered
explicit row still launches when the cache omits its model. `status` shows configured tiers by stage
and account, and the `wf-codex` usage line records the tier passed on each run. Before restarting the
engine, run `wf-validate --convert-model-table <file>...` on old workflow and project settings files.
It rewrites workflow YAML and JSON in place and replaces project settings JSON with YAML.

A Claude row can name another of your Claude accounts (`account: second`, mapped to its config directory
under `claude.accounts`). Its stage runs as a headless `claude` process of that account, with that account's
own permissions, and waits there for the reset when the account is at its limit. See
[A stage on a second Claude account](docs/queue.md#a-stage-on-a-second-claude-account-account-on-a-claude-row).

## Documentation

The full documentation is the site **https://axgord.github.io/claude-workflow/** (sources in `docs/`).

| Page | Covers |
|------|--------|
| [Getting started](https://axgord.github.io/claude-workflow/getting-started) | Install channels, the `wf-*` commands (`wf-validate` checks that a project's workflow files load, `wf-orphans` lists the processes a worker left alive in its worktree), the CLAUDE.md snippet, one task or a queue, your own workflow, permissions, trusting a project's exec states (Claude Code's folder trust, `wf-trust` as the fallback; what consent does and does not protect against, and the guarded writes of the trust record and the global workflows directory, denied for an agent unless `trust_gate: ask`), the opt-in memory write gate and agent cap, the tool read gate and its capability probe, the uncommitted work guard (a `git` call that would lose unsaved changes or take changes the session did not make is refused; on by default, `git_tree_gate: off` per project), the failed `cd` guard (a command that would go on in the start directory after a `cd` that fails is refused; on by default, `cd_chain_gate: off` per project) |
| [Concepts](https://axgord.github.io/claude-workflow/concepts) | How it works, bundled workflows and skills, MCP tools |
| [Use case: anyparse](https://axgord.github.io/claude-workflow/use-case-anyparse) | A real project on the engine: a queue line's way by its difficulty, with the project's own numbers |
| [Use case: the engine](https://axgord.github.io/claude-workflow/use-case-engine) | The engine built with itself: how a change reaches running sessions, one queue for two repositories, a field report as a line, the engine's own numbers |
| [Workflow YAML](https://axgord.github.io/claude-workflow/workflow-yaml) | The file format, three-tier loading, `extends:` |
| [Hooks](https://axgord.github.io/claude-workflow/hooks) | Subagent stop, driver reports and background shell ownership |
| [Action states](https://axgord.github.io/claude-workflow/action-states) | `exec`, `fetch`, routing, fan-out, guards, restart |
| [Thread pool](https://axgord.github.io/claude-workflow/pool) | Why parallel agents queue: leases, budget, priority, `wf-run` |
| [Task queue and dispatch](https://axgord.github.io/claude-workflow/queue) | Queue tools and dispatch |
| [Dashboard and plan pane](https://axgord.github.io/claude-workflow/dashboard) | The plan pane, the live map, the status line |
| [How this differs from Claude Code's built-in Workflow](https://axgord.github.io/claude-workflow/vs-claude-code-workflow) | A side-by-side of the built-in Workflow tool and this plugin, and how their files coexist |
| [FAQ](https://axgord.github.io/claude-workflow/faq) | Troubleshooting |
| [Development](https://axgord.github.io/claude-workflow/development) | Commands, source layout, the site, the replay, the banner |

On resume, the picked-up sessions belong to the new process. After a normal `Stop`, an idle root is
picked up silently and work continues on the owner's next message. If the previous process was cut off
mid-turn (or a `StopFailure` ended it), or a root still has a linked agent, a dispatcher campaign, an
exec step or a live session below it, the plan pane submits one turn with instructions to wake the
drivers and check their workflow status, before the owner types a message. That turn counts as
delivered only when a turn has ended after it: until then the pane submits it again with a backoff,
and after five quiet minutes it says so in a pane row and a notification.
A human wait can declare `human.resume: <command>` to restore its preview once per pickup,
before the wait is announced. A failure is shown with the wait and does not move it.
The plan pane raises one host notification (task id and the question's first line) per new unanswered
human wait, with no agent in the path; a refresh, a restart or a second window does not repeat it.
A notification call that fails with an error is logged once for the wait and not tried again.
After an answer, the dispatcher wakes the same linked driver; only a failed SendMessage
causes a replacement. This keeps the worker’s hand-back with its spawning driver.
The workflow module sends that driver its wake too and records the result. A driver the host no
longer delivers to, or one that takes no step past the wait state's `stale_after`, shows as
`driver gone: re-spawn from driver_call`, never as a wait on its worker.
For an answered human wait with no linked driver, the plan pane shows “main: transition”
and the route to take, including in the default queue-backed Plan tab and narrow single-task view.
Conversation handovers are retained for 30 days after they were last written or followed.
If the process changes conversation ID, including on a fork after resume, its active sessions
and pending continuation follow the new ID; sessions owned by other processes stay with them.
A `claude` that an exec step starts is its own process to the hooks: its exit suspends nothing of
the outer one. When no conversation ID is recorded for a process, `resume` says the old one stays.

The queue documentation covers `queue_next`, `queue_add_batch`, `wf-queue`, and the refusal of hand edits.
Repeated owed-step or dead-dependency hand-back records leave the queue file untouched.
The engine records every hand-back to the main conversation (a human wait, a question, an owed step,
a dead dependency, a starved line, lessons, a report, a Codex wait, a handover, news of a cloud line, a notice)
in the dispatching session when it arises; the plan pane delivers each once and
redelivers an unacknowledged one after a restart. The dispatcher agent sends main only the answer to a
question of main's own, by `SendMessage`; its stop hook refuses such an answer left in plain text.
Each arrives as one line, those pending together in one prompt; the `status` call the line names answers the
whole record and what to do with it. The DRIVER block and the `DISPATCH MODULE` block both say what each kind
asks of main.
An `urgent` or `high` line that a `touches:` overlap keeps out past `starved_after:` minutes (queue header,
default 60), and a line a running task waits on that the pick cannot admit, raise a `STARVED` line.
The limits in the header (`starved_after`, `stale_task_after`, `agent_ping_after`, `agent_parent_after`,
whole minutes) are set and removed with `queue_header` or `wf-queue --header-set`.
A file a running line's branch changed outside its `touches:` counts in the overlap as that line's own
(`outside_touches:`, one note per file, a warning in the pick's reply). A worktree git is at work in (a merge,
a rebase, an unfinished checkout) is not measured: what was recorded stands, and the pick says so.
Where a formatter change reflows many files, the header key `layout_check:` names a project command that says which
were changed in layout only; those are not claimed ([Files changed in layout only](docs/queue.md)). A pick gives its
reads of the running worktrees a fixed share of its step's time and answers with what it has, and the bundled
`batch` workflow runs a pick its timeout cut twice more before it asks you ([A slow pick](docs/queue.md)).
A `touches:` entry may name a Markdown section (`docs/testing.md § The slice gate`): two sections of one file
overlap only when one is or holds the other, and a branch's Markdown edits count by section
([Sections of a Markdown file](docs/queue.md)).
Where a repo's merge driver merges JSON record by record (header `record_merge:`), an entry may name a record
(`apq.json § lint.rules.max-parameters`), and a branch's edits count by record
([Records of a JSON file](docs/queue.md)).
A blocked task can retry in the same session and follow the usual worktree preparation.
While a newer session owns a running queue line, closing the earlier session leaves the line
running and records which session owns it.
Closing a custom batch task with a failure reason fails its running line if it still owns the claim
and reaches a terminal without a queue mark, even after cleanup steps. Retrying in place clears that decision.
With `WF_DISPATCHER` on, an unlinked campaign at `report`, `collect`, or `dispatch` returns the DRIVER
handoff on start, status, or transition. Spawn the dispatcher, link it, then wake it with
`continue`. A new or replacement dispatcher reads its ID after that wake and passes it as
`actor` on task starts. Concurrent starts of the same line under the campaign create one
live task session. After an upgrade, restart pickup restores a saved nested campaign's dispatcher link.
The link ends when the campaign returns to its parent workflow.
With `WF_DISPATCHER=module` no dispatcher agent runs: the engine links the plan pane module as
`workflow-module` and the module starts tasks, spawns their drivers and frees slots, only while
the main conversation's window is open ([Queue][queue]).
When a linked dispatcher, task driver, or worker stops on a Claude usage limit,
the workflow module wakes the owning conversation once after the reported reset,
even with the plan pane closed. Main resumes the dispatcher, which wakes the task
drivers. For stops without reset text, configure
`node <plugin>/hooks/workflow-limit-statusline.mjs` as a prefix to your Claude Code
statusline command. Without a reported reset, the module waits for the queue's stale window.
Task drivers look up the linked dispatcher before sending a report. They hand back once
to their dispatcher spawner; after a manual replacement, reports go directly to the new
agent. A hook refuses a driver's `SendMessage` to its spawner, which would resume the
dispatcher one level deeper; a dispatcher that is too deep asks main to wake it.
A driver already mid-flow sends one REBOUND to the current dispatcher, refreshes
its task status, and continues. The
task's done prompt includes the SHA recorded in the queue, and the engine saves land
reports for the replacement's next LESSONS batch even if the driver cannot reach it.
An MCP queue add, batch add, edit, or mark that opens admission runs or queues a pick
for a linked dispatcher. Pick rows carry the task columns, including workflow from the line,
then the queue header, then the research default when available. A recorded human-wait answer uses the same pick, and a
`parent_answer` queues a wake so the dispatcher can relay the decision.
A task's later Codex worker briefs end with its `parent_answer`s; review briefs do not.
A `batch-task` or `engine-task` Codex `LESSONS:` line is a record only if its payload starts with `{`; `none` is not.
The owning Claude Code workflow module delivers the wake even with the plan pane closed.
A task’s nonempty `ask_parent` also queues a main-conversation wake, including when a
dispatcher is linked: the link alone cannot establish that its agent is still running.
The wake names the question and task; repeated writes while it is pending share its ID.
Automatic delivery needs a recorded conversation ID and a workflow module that supports
dispatcher wakes. The reply gives a manual wake to use if delivery is unavailable or
unconfirmed. At `collect`, a dispatcher with only `refill: pick` uses that route.

At `report`, a linked dispatcher uses its `refill: pick` route. One server claims that
refill. If the pick fails, the reply names the session, its new state and any retry.
For an unlinked session, the reply names the session and next action for main.

A queue with `cloud_slots:` (opt-in, [Queue](https://axgord.github.io/claude-workflow/queue)) has a
second window for lines that run in cloud sessions: the plan pane, its band and the dashboard draw
it as its own `Cloud` group, and `/wf-window cloud N` sets it. Without the key nothing shows. With
`cloud.run` in the project's settings the engine starts those sessions and collects their results;
with its `status_branch` each row also shows the step the cloud session is at, and since when it is
silent, which the main conversation is told once when the step passes its own limit; a run that still
tells its step is not failed at the time limit. A result pushed after a line was failed
for time is still taken. With `questions: true` a cloud session that needs a decision asks the
conversation that owns the queue, and `answer` sends the reply back into it; Remote Control is not
needed. A line whose result is back goes before every line that is not urgent and may take a reserve
slot; at most two such lines run at once.

The plan pane commits a wider queue window before it runs a refill. Refresh recovers
pending wakes. The pane checks for dispatcher progress after the host queues a wake.
If the dispatcher stays idle for 30 seconds, the next refresh asks main to resume
the linked agent with `SendMessage`. If the host refuses the send as "not resumed", or the agent
is ended or gone from its list, the pane asks main to resume it. If the refusal says the work
"stays stopped until the user asks", it goes to you instead: a pane line names the agent,
since main cannot resume it either. If the host reports that the link is gone,
the pane asks main to replace it. For an agentless session it gives main the refill or spawn
instructions in a new turn when the owning conversation becomes idle. With no dispatcher
session, the pane rechecks the wake, admission and dispatcher presence when the owner’s
turn starts. Only a current wake supplies start instructions. The window change reports
`wake pending` while delivery is outstanding. Refresh retries a wake if reload cancels
its timer before delivery begins. Answering or acknowledging a task question removes it
from the pending main wake; other questions remain. Preparation rechecks the current
unanswered questions immediately before submission. A conversation process submits a
wake ID at most once while it lives. Delivery to main is at least once. After a sender exits,
a pane in the same conversation can resend an unacknowledged wake with the same ID.
If an older pane left a start request without a conversation ID, run
`/wf-window recover` in the conversation that should start the dispatcher.
After a window raise, the CLI also prints the `SendMessage` call for a linked
dispatcher at `dispatch`. With the plan pane open, a raise at `collect` is
refilled by the engine itself; the dispatcher agent is woken only when that pick
admitted lines. `status` at `collect` marks its `Last pick:` block with its time
and window, and `stale: header changed since` once the window changed.
A `reserve_slots` raise that makes an answered wait, an `urgent` line or a returned
cloud result admissible wakes the dispatcher the same way; any other raise wakes nobody.

Lines that only window 0 keeps out are a pause, not the end of a run, with or without
a reserve. A raise, or an urgent line for the reserve, takes a linked dispatcher out of
`paused` by itself; a raise during the cross-check is taken when the run reaches `report`.

Set `lessons_every` through `queue_header` or `wf-queue`. It also covers task sync and linear landing,
the model table, drivers, agent types, the curator (`wf-curator`; hygiene at `queue_add`), and the routing census
(`wf-routing-census`). Curator hygiene asks no required key of a parked line, reports no forbidden word on a done one,
and calls two lines duplicates only when their whole text is the same. Curator calibration also judges a
model-row change that no commit shows (one made in `settings.local.yaml`), from the rows the lands ran on.

An `executor: codex` queue task can use the bundled `batch-task` paths for work,
fix rounds, review and verification. A workflow that extends `batch-task` inherits those
paths and uses the execute row for fixes when its table omits `fix`. The bundled `parent_fix`
route from `blocked` takes a fresh `parent_fix_brief` to run a Codex fix, check and build
the branch, and review the exact synced tip. Heirs that keep the bundled repair action
also pass the brief in the transition. Custom repair actions can consume a stored brief.
The resolved review model selects the review route, not the line's `executor:`: a `light`
review that resolves to a Claude model goes to the Claude review even when the driver took
`codex`, and an empty diff (a research line) is reviewed by its report.
A FIXES from either review (Claude, Codex or the Claude fallback) records the verdict line in
`fix_cause` and the review file in `review_file`, whatever route the heir's review takes (on
`fix` the engine takes a FIXES `set.review_text`, or with no `set` the verdict line of the
filed review). A route that files elsewhere records its own file. A state named `work` with no
`signal_vars` of its own signals both on a revisit, so an heir's replaced `work` still shows them.
See [Codex stages](docs/queue.md#codex-paths-in-batch-task) for the routes.

A `batch-task` reviewer asks for FIXES only on an unmet requirement, a regression or real defect,
or a missing test or pin the brief asks for. New edge cases, extra evidence, harness hardening and
wording go to a `## Follow-up lines` section of the review. A re-review asks only for unresolved
items and regressions of the fix round.

From the third review, a FIXES whose new findings are rarer cases than the last round's goes to
`review_risk`: the parent asks you to fix, or to accept the risk and land with the findings open.
The bundled `coding` review asks the same before it goes on. See
[rarer findings](docs/queue.md#rarer-findings-the-user-chooses).

A fix round that answers only `[docs]` or `[report]` items, and changes only prose, gets no new
review in `batch-task` or `engine-task`. See
[prose-only fix rounds](docs/queue.md#a-prose-only-fix-round-is-not-reviewed-again).

`batch-task` also has an optional read-only recon before the first worker, off until a project's
settings give `model_table.batch-task.recon` a difficulty range, then from difficulty 4 (context
`recon_min_difficulty` moves it). It runs the project's `.claude/workflows/recon-facts` hook when
`wf-trust --check` allows it, then a Claude or Codex recon that answers `proceed`,
`premise_failed` or `split`; the last two go to the parent. A heir with its own planner replaces
`recon_next` to put the planner after the recon. See
[the recon](docs/queue.md#an-optional-recon-before-the-work-recon).

The bundled `research-task` answers a `kind: research` line with a checked and verified report,
on Claude or Codex, and no code. A project adopts it with a workflow file that says
`extends: research-task`; its research lines with no `workflow:` then run that file. A `codex:`
row on a stage that no state runs on Codex is refused when it loads. See
[the research flow](docs/queue.md#the-research-flow-research-task).

### Process checks on Windows

Windows has no `ps` and no `lsof`. There the engine reads the process table, a process's start time and its
parent from the PowerShell every Windows ships (`Win32_Process`), and ends a group with `taskkill /T /F`.
The start time still tells a reused pid from the owner that died. `wf-orphans` reads each process's working
directory from that process's own memory, and the sweep for marked Codex descendants reads their environments
the same way. macOS and Linux keep their `ps` and `lsof` calls unchanged.

A process of another user, or a protected one, cannot be read this way: `wf-orphans` then lists it by its
command line only.

## Contributing

Run the full leased check before committing. A test of your change that must pass on Windows runs on the Windows VM
with `scripts/test-windows.sh <test files>` (your own task's files only, one job at a time; it leases
`WF_WIN_THREADS` pool threads, default 4, for the VM's load; exit 69 means the VM is down; the run sets
`WF_TEST_TIMEOUT_FACTOR` 3, which scales the budgets of tests that start a nested vitest). An `engine-task` worker
of a Windows-related line runs it on its new and changed test files before its first review handback and reports the
result, or `VM not reachable`.
A release is cut by the repository's `release` workflow (`.claude/workflows/release.yaml`), which asks you once,
before the push that publishes. Before a release,
`scripts/smoke-release-windows.sh` builds the release tree locally, copies it to the VM and runs the fresh-install smoke
there (plugin install, `entry` and a project `master.yaml`, the hooks, pause and resume, the trust gate on a `/c/...`
write); it pushes nothing. The full Windows
suite is the `windows-latest` CI job (informational, `continue-on-error`, until `ENG-WIN-HOOKS-NODE`,
`ENG-WIN-PROC`, `ENG-WIN-JQ` and the proposed `ENG-WIN-EXEC-SH` have landed). README prose is
checked with `node scripts/check-docs-width.mjs README.md`. See
[Development](docs/development.md). The hook tests use an isolated
linked worktree so they exercise the width check in both CI and local checkouts.
The hook checks staged content, skips a deleted README, and the host gate preserves width diagnostics.
Vitest isolates home, Claude and checkout settings; test-created fixtures keep their settings.
Playwright still finds its normal browser cache. Site browser tests allow teardown
as long as setup so a busy host can close the browser.

On `engine-task`, the review prompt starts with the executor step. Three review fix rounds are available;
only a FIXES on visit 4 blocks for the parent.
Every return to `blocked` includes current precheck findings, including master and branch HEAD SHAs
when they diverge; gate failure replies include the retained output.
Codex workers run static checks and focused tests before committing.
Pool timing tests start release delays after the waiter enters the queue.
The macOS efficiency pool test uses a taskpolicy stand-in to check the command
and budget bypass without waiting for a throttled child.
From `blocked`, the parent can request `parent_fix` with a nonempty `set.parent_fix_brief` in the same transition.
It runs the configured Codex fix chain with the usual limit waits and retries, then checks and gates the branch.
Each task has two parent-directed fix rounds. Each accepted fix opens a fresh four-visit parent review budget.
In `engine-task` the brief is also appended to `decisions.md` in the task's logs directory, and every
reviewer brief says that a ruling there binds the verdict, so a ruled-out review item is not listed again.
When the next step is a call only the user makes, `blocked` takes `ask_user` with `set.ask_question`: the line goes
`awaiting` and gives back its window slot and its `touches:` claim, and the user's answer returns the task
to `blocked` as `parent_answer`, which the driver acts on without asking the parent again.
After `parent_fix`, `parent_edited` or `regate`, landing requires a MERGE review of the exact branch tip.
When the review budget is exhausted, the task returns to `blocked` with the reason.
Review FIXES cover the brief’s scenario, existing behavior regressions and requested documentation or test pins.
New edge cases and unnamed crash, restart or race paths go to LESSONS.
Re-reviews check unresolved items and fix regressions.
After a rebase, engine reviewers compare the approved patch with the rebased patch using
`git range-diff`; read-only reviewers can also run `git cherry`, `diff-tree` and `whatchanged`.
The first Codex round uses the `execute` row.
Codex fix rounds, including rebase conflicts, use the `fix` row and its `codex.stage_bands.fix` chain when configured.

A stale task with a linked worker checks its transcript, worktree and log directory for recent writes.
A write within `stale_task_after` or the state's `stale_after` (the longer) means wait; otherwise the
stale notice reports the last known activity. The dispatcher returns the notice without proposing
closure, and the parent can wait or respawn the driver.
A session whose child ran longer than its `stale_after` is timed from the child's end, not from its
own last call.
A task waiting for your answer is never stale, even to a server that cannot load its workflow.

With `agent_ping_after` in the queue header (or `ping_after` on a state), the watchdog also watches
each agent linked at a task's step. A silent one is first pinged through its driver, and you hear of
it only if it stays silent for `agent_parent_after` more. A last line that never reached the driver
is handed to it, quoted.
The notice says what the agent did last, a call with no result included (most likely a permission
prompt). Time the machine slept is no silence, nor is one call that waits for the pool or runs under
its lease. The plan pane shows each running task's agent silence.

Held task conditions and deadlines are checked every minute, waking the dispatcher or main when
attention is due. The dispatcher also reports Codex limit waits whose reset is over an hour away.

The host runs the full leased check after each commit, including a rebase conflict resolution.
A red gate saves its output under the queue’s `backups/slice-logs/<task>/gate-N.txt` and passes it to the fix worker.
The file caps output at 12,000 bytes, keeping failing-test sections and error lines ahead of ordinary output.
Recognized diagnostics start sections with up to 40 continuation lines; passing test lines are ordinary output.
Generic failure and error lines follow recognized diagnostics, ahead of ordinary output.
Failure sections get an equal share of the available space before leftover bytes extend them in order.
The minimum share is 600 bytes. If some sections cannot get a share, the log reports how many it omitted.
A cut section ends with `[section truncated]`. An oversized header is clipped at a UTF-8 character boundary.
Completed output is published atomically so an interrupted write cannot leave a partial numbered log.
The workflow allows three `gate_fix` visits in addition to the review fix rounds. A fourth request blocks.
Fixable landing failures have two separate `land_fix` visits. Under the Claude fallback policy, each gate or landing
fix can rerun on Claude even when the ordinary fix fallback budget is exhausted. Each reply includes the current brief.
On macOS and Linux, `wf-codex` uses a Node supervisor for detached children, including children
with a clean environment whose parent has exited. It escalates interrupts against Codex and preserves its
exit status while cleanup finishes. On macOS, a fresh process scan confirms cleanup.
Before spawning Codex, the account lease records the attempt, pending native cleanup and the kernel boot UUID
when available (`kern.bootsessionuuid` on macOS, `/proc/sys/kernel/random/boot_id` on Linux).
After launcher death, the pool reaps marked processes in other groups before reuse. Unconfirmed cleanup keeps
the account locked on the same boot, even if the clock changes, because some descendants have no marker.
Recovery frees a pending lease after a reboot only when the recorded and current boot UUIDs differ,
even when the lease has no recorded process group. If either UUID is unavailable, the lease stays held.
Each Codex stage takes the first free account in its configured chain, skipping accounts that reported a limit
in that attempt. If every eligible account is busy, the stage takes the first one that becomes available.
A `batch-task` stage under the `claude` failure policy does not wait for a busy account: its Claude fallback takes it.
Each account runs one worker at a time, including while that worker waits for a pooled command.
The [account lease](docs/queue.md#an-account-chain) protects shared Codex credentials and cache writes.
The active account and selection reason appear in `status`, pool status and the pane's Pool tab.
In wait mode, a lease timeout uses one attempt for each eligible account, with up to two attempts per account.
The stage waits for a usage-limit reset only after every entry reports a limit in that attempt.
The plan pane, dashboard, `sessions` and `status` show the accounts, their resets and the retry time.
At the earliest reported reset, the stage retries the whole chain. If any account omitted its reset,
it also probes the chain every 30 minutes until a probe succeeds or that reset arrives;
credits-depleted responses use the last successful account window readings to select a reset
of a window that was at least 80% used and has not reset yet, or probe every five hours when
no window qualifies. A refusal after a weekly reset
asks the parent about a possible billing stop, even if an earlier five-hour reset failed.
The wait notice includes the next probe or retry time.
The parent can retry early by setting the task session's `parent_answer` to `retry`.
Off a limit wait, `retry` is a plain answer for a state with a `retry` transition and is refused elsewhere.
After an upgrade, stages waiting on old account limits retry with their configured chain.
If recovery stops before a replacement wait starts, the next restart still retries the stage.
After a restart, `status` shows any current Codex wait immediately while recovery runs.

`wf-codex --image ABS_PATH` hands Codex an image with the prompt. `wf-codex judge` is a shadow look at
screenshots for a workflow's `exec:` state: it takes the account chain and lease of any Codex run, writes
`MATCH` or `MISMATCH` and the reasons (else `SKIPPED: <reason>`) to `--out`, exits 0, and never waits on a
limit. With `--context SESSION:KEY` it also writes the verdict line into that session's context. See
[a shadow look](docs/queue.md#a-shadow-look-at-screenshots-wf-codex-judge).

A job a workflow starts and does not wait for hands its result back by itself: an `exec:` state with
`detach: { result_key: KEY }` routes on at once, and the command's first stdout line lands in
`context.KEY` when it ends. See [detached exec](docs/action-states.md#detached-exec-—-detach).

## License

MIT

[yaml]: https://axgord.github.io/claude-workflow/workflow-yaml
[action]: https://axgord.github.io/claude-workflow/action-states
[pool]: https://axgord.github.io/claude-workflow/pool
[queue]: https://axgord.github.io/claude-workflow/queue
[agents]: https://axgord.github.io/claude-workflow/queue#agent-types
[hooks]: https://axgord.github.io/claude-workflow/hooks
[tool-read-gate]: https://axgord.github.io/claude-workflow/getting-started#tool-read-gate
[concepts]: https://axgord.github.io/claude-workflow/concepts
[restart]: https://axgord.github.io/claude-workflow/action-states#restart-suspend-and-resume
[dashboard]: https://axgord.github.io/claude-workflow/dashboard
[vs]: https://axgord.github.io/claude-workflow/vs-claude-code-workflow
