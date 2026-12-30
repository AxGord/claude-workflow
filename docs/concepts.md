---
title: Concepts
description: Workflows, states, sessions, transitions, child sessions, bundled workflows, skills and tools
---

# Concepts

**Two ways to use it.** *One task:* with the CLAUDE.md snippet every conversation starts the `entry` workflow, which picks a bundled one (`bug-fix`, `coding`, `new-feature`, ...) and hands the agent one prompt at a time; a named one starts with `start({ workflow: "bug-fix" })` or by asking. *A queue:* for many tasks, a queue file plus the `batch` workflow runs one task workflow per line, several at once, each under a driver agent in its own worktree, rebased and landed as one commit. A workflow of your own comes from asking the agent (it loads the bundled `wf-yaml-authoring` skill) or from writing the YAML by hand. Step by step: [Getting started](/getting-started).

## The vocabulary

- **Workflow** — a YAML state machine: a name, an `initial` state and a map of states. Bundled ones live in the plugin, yours in `.claude/workflows/` ([Workflow YAML](/workflow-yaml)).
- **State** — one step. A prompt state hands the agent a prompt and lists the transitions it may take; an action state (`exec`, `fetch`) runs a command or request by itself and routes on the result ([Action states](/action-states)); a terminal state ends the workflow with an outcome.
- **Session** — one run of a workflow, with its current state, context and visit counts, persisted as JSON. `start()` creates it.
- **Transition** — a move from the current state to another, named by the agent through `transition()`; the engine validates it, advances and returns the next prompt.
- **Child session** — a state with `sub_workflow:` pushes a nested workflow as a child session; when it ends the parent continues at `on_complete` or `on_fail`. A parent can also spawn child sessions for sub-agents (the task queue does this for each task).

## How It Works

```
Agent                       Engine                          Storage
  │                           │                               │
  ├── start() ───────────────►├─ snapshot workflows ─────────►├ session.json
  │◄── initial state prompt ──┤                               │
  │                           │                               │
  ├── transition() ──────────►├─ validate & advance ─────────►├ update JSON
  │◄── new state prompt ──────┤  (push/pop sub-workflows)     │
  │                           │                               │
  ├── transition() ──────────►├─ terminal state? ────────────►├ mark complete
  │◄── done ──────────────────┤  (auto-pop to parent)         │
```

1. `start()` — creates a session, snapshots all workflow definitions, returns the initial state prompt
2. `transition()` — validates the transition, advances state, handles sub-workflow push/pop, returns the new prompt
3. Every mutation is atomically persisted to JSON (temp file + rename + lockfile)
4. Dashboard visualizes sessions and workflow graphs at `localhost:3100`
5. Sub-workflows form a stack: a state with `sub_workflow:` pushes a nested workflow (max depth 10) and the engine pops it when it completes
6. Snapshot isolation: workflow definitions are frozen at session start in the server that started it, so a hot-reload never changes a running session
7. When any bundled template fails to reload (schema, `extends` or validation) the whole previous bundled set keeps serving and `list` shows the failure with its reason; a workflow that failed to load is never reported as `not found`
8. Runtime overlays: `modify` adds, changes or removes states and transitions of one session without touching the YAML files
9. The SessionStart hook provisions the bundled skills, keeps unedited copies current and injects the workflow context
10. A delivery is the agent's `context_set` of its state's `delivers:` key, not the end of its turn: the engine records it, sets the tokens key from the agent's transcript, and shows the driver and its dispatcher a `DELIVERY:` line at their next `status` / `transition` ([Delivery](/action-states#delivery-—-delivers))

## Bundled Workflows

| Workflow | Description |
|----------|-------------|
| `entry` | Single entry point — analyzes task, loads skills, routes to sub-workflows. Formerly `master`: the old name is a deprecated alias ([workflow YAML](/workflow-yaml)) |
| `coding` | Code writing pipeline: think → delegate → write → review → verify |
| `docs` | Text-only edits (skills, prompts, CLAUDE.md, memory, reports): write → verify — no lint, tests, or reviewer agent |
| `bug-fix` | Standard bug fix: classify → diagnose → fix → verify |
| `new-feature` | New feature implementation with planning and testing |
| `debugging` | Diagnose first, fix never (until diagnosed) |
| `code-review` | Code review with per-file deep analysis |
| `explore` | Codebase exploration — understand structure, trace code, find patterns |
| `investigate` | Resolve unknowns before deciding on action |
| `planning` | Explore, design plan (tasks and steps), record workflow context |
| `testing` | Testing verification — unit tests first, then integration |
| `web-research` | Check existing knowledge, then delegate to web subagents |
| `reflection` | Self-reflection after significant tasks — evaluate, classify, act |
| `subagent` | Lightweight routing for sub-agents (no chat/plan/reflect) |
| `file-code` | Per-unit coding (one file or a coupled group) — spawned by coding/bug-fix for each unit |
| `file-review` | Per-file deep review — spawned by code-review for each file |
| `lint-review` | Trivial-diff review — engine-run lint, act on findings, one intent re-read |
| `batch` | Long-running task queue: the engine admits lines into the window (`after:` / `touches:` / `owner:` / pause), one `batch-task` child per task, one fresh-eyes review of the combined diff; experimental opt-in `WF_DISPATCHER`: a dispatcher agent launches the tasks |
| `batch-task` | One queued task, run by a haiku driver (`driver:`): difficulty → model/effort (`model_table`) → worktree → worker → reviewer chosen by the diff → merge + `land_test` under the repo's land lock → mark done → lessons filed → cleanup |
| `research-task` | One `kind: research` queue line: a read-only investigator's report, an independent verifier, one fix round at most; no code, no land ([The research flow](/queue#the-research-flow-research-task)) |
| `curator` | The project's tidying run, started when the engine finds a job due (`.claude/curator.yaml`): counts by script, one judge, a verifier for text edits, apply under the project's consent, yield → next interval ([Curator](/queue#curator)) |
| `review-push` | Review uncommitted changes, then commit and push to GitHub |
| `github-init` | Initialize git repo and create private GitHub repository |

Before their review, `coding` and `bug-fix` apply the linter's autofixes (Haxe, `apq lint --fix --changed-since`) to the lines the change wrote. A run that fails or passes its 30 minute limit leaves the files as they were. Without `apq`, a lint config or a changed `.hx`, the step is skipped.

Reflection loads the bundled `knowledge-placement` skill and routes each lesson by its one table, first row that fits: a tool or lint rule, a workflow, a skill, the project's instructions, a doc, a call of the user, and only then memory.

Every end of the `entry` workflow but `init` passes through reflection (research, explore, a quick commit and a failed review-push included), and a `chat` turn where the user corrects you, makes a call or says "remember" takes its `lesson` transition into it. The start block says nothing of this.

A process habit the user corrected goes to a skill, not to memory; a row the agent cannot write itself (a tool, the instructions file) comes back as a proposal with its text and repo. A workflow suggestion waits for the user's answer before the reflection closes.

A lesson for a bundled skill is written to your own `learned-<name>` beside it, never into the shipped text ([Learned skills](#learned-skills-your-lessons-beside-the-shipped-text)).

The batch task workflows have no reflect step by design. A skill edit a worker proposes there is handed to the dispatcher with its lessons (about 4 in 564 lesson blocks so far). A worker's or reviewer's lesson record carries an optional `dest`, the row of the same table it belongs to, and the dispatcher's fold files each group as that row ([lesson records](/queue)).

The `coding` workflow, drawn by the dashboard's own renderer (click a state to read its prompt; the [landing page](/) draws every bundled workflow):

<WorkflowGraphs workflow="coding" :picker="false" />

## Bundled Skills

Skills are reusable knowledge modules loaded by workflows via `Skill()`. The plugin ships 31 of them in two sets and serves both itself: nothing is copied to your machine.

- **The default set (15)**: universal, stack-free skills, in `templates/skills/`.
- **The stack pack (16)**: skills for a language, a domain or a tool, in `templates/skills-stack/`. `coding-skill-selector` loads one when the task needs it.

Both directories are the plugin's skill directories (`skills` in `.claude-plugin/plugin.json`). Each skill is hidden: it is not in the model's skill list nor in the `/` menu, and `Skill("<name>")` loads it by its bare name ([how serving works](#served-by-the-plugin)).

### The default set

| Skill | Description |
|-------|-------------|
| `coding-skill-selector` | Select and load coding skills by file extensions and domains (a template: add your own mappings) |
| `preferences` | Template for personal coding preferences (fill in your own) |
| `architecture` | Simplicity-first architecture decisions |
| `task-delegation` | When and how to delegate to subagents |
| `debugging` | Debugging meta-patterns: what to do when fixes don't stick |
| `wf-yaml-authoring` | Reference for authoring workflow YAML: state types, skill gates, exec/fetch action states (not Claude Code's own `workflow-authoring`, which covers its native JS workflows) |
| `browser-verify` | Browser-automation verification gotchas: stale captures, caches, headless limits |
| `ci-github-actions` | GitHub Actions workflow gotchas |
| `claude-code-config` | Claude Code configuration gotchas |
| `mcp-setup` | MCP server setup and troubleshooting |
| `debug-bridge-scaffold` | Meta-skill for creating debug bridges for new technologies |
| `skill-manager` | Create, install, update, optimize skills |
| `web-reading` | Fetch web content via subagents |
| `cleanup` | Clean .claude directory data |
| `knowledge-placement` | Where a lesson, rule or fact goes: tool, workflow, skill, project instructions, docs, a user's call or memory; the one order every classification uses |

### The stack pack

| Skill | Description |
|-------|-------------|
| `lang-haxe` | Haxe language gotchas (incl. macros, null safety, hxcpp) |
| `lang-python` | Python language gotchas |
| `lang-as3` | AS3 / AIR 51 language gotchas |
| `apq` | When and how to use apq for structural Haxe navigation |
| `apq-write` | The write side of apq: mutation ops, patch, new, fmt, lint --fix; loaded before an agent writes `.hx` |
| `domain-yolo` | YOLO object detection model selection |
| `domain-pixi` | Pixi.js v8 masking and graphics gotchas |
| `domain-reid` | Person re-identification ML gotchas |
| `domain-gamedev` | Game dev precision and physics gotchas |
| `domain-pony` | Pony (Haxe cross-library) gotchas |
| `domain-ui` | UI component architecture: ownership, state, events |
| `target-hxcpp` | hxcpp target gotchas (GC, threads, externs, boot order, generated C++, value boxing), for any Haxe code built for cpp |
| `target-openfl-native` | OpenFL/lime native target specifics (display tree, lime/NDLL build, platform details); load with `target-hxcpp` |
| `build-cmake` | CMake build system gotchas |
| `aws-lambda` | AWS Lambda .NET deployment gotchas |
| `ide-zed` | Zed IDE integration rules |

A workflow's `skills:` group names only default skills, or a stack skill as optional (`?name`: the gate says "load if available, skip if not found"), so a missing stack skill never blocks a gate.

### Served by the plugin

Measured on Claude Code 2.1.353 with a probe plugin:

- A bundled `SKILL.md` has no `description` and sets `user-invocable: false`, so it stays out of the skill list and the `/` menu. The description's text is the first paragraph of its body.
- `Skill("<name>")` and `Skill("workflow:<name>")` both load it, in a subagent too.
- A same-named skill of yours (`~/.claude/skills/<name>`) or of the project (`.claude/skills/<name>`) loads for the bare name instead; the plugin's stays reachable as `workflow:<name>`.
- The skills exist only where the plugin is enabled: a project-scoped install leaves other projects without them.

An update of the plugin updates its skills; removing the plugin removes them.

### Learned skills: your lessons beside the shipped text

Reflection never edits a bundled skill. A lesson for bundled skill `<name>` goes to `~/.claude/skills/learned-<name>/SKILL.md`: one file per bundled skill, sections appended. The shipped text stays the plugin's, so every update reaches it.

Claude Code loads the sibling by its description ("Your own lessons for the `<name>` skill - load them whenever `<name>` is loaded or its topic comes up"). A probe on 2.1.327 loaded it that way, with and without an explicit `Skill("<name>")`, so no workflow's `skills:` group names it.

- `wf-skills` ignores `learned-*`: never shipped, updated or removed (`remove` keeps it); `list` shows it under its own heading.
- A wholly new skill that reflection creates is unchanged: a new personal skill.
- A copy of a bundled skill you enriched by hand loads instead of the plugin's and gets no update. `wf-skills diff <name>` shows what you added.
- `wf-skills split <name>` moves the added blocks and files into `learned-<name>`, saves your copy to `$STATE_DIR/skill-backups` and removes it, so the plugin's version loads again.
- `split` refuses, writing nothing, when your copy changes or removes a shipped line, deletes a shipped file or adds a line to the frontmatter.

Promotion into the bundle is the maintainer's act: read the learned text, generalise it, commit it to `templates/skills`. Nothing promotes it automatically.

### Updating and removing the skills

The skills update with the plugin: a new plugin version brings the new texts, and nothing is copied or recorded on your machine.

**Moving from an older release.** Releases before this one copied the default set into `~/.claude/skills/` and recorded each copy in `$STATE_DIR/skills/manifest.json`. While that manifest exists, the SessionStart hook runs `wf-skills migrate` once:

- A recorded copy whose files equal a version some release shipped (`templates/skills-history.txt`, rebuilt by `npm run skills:history`) is removed, so the plugin's version loads.
- A copy you edited stays: it is your override from then on, named once in the hook's output.
- A `learned-*` skill, a skill the engine never shipped and a skill directory that is a link are never touched.
- In a skills directory that is a symlink, or lies under one, nothing is deleted: the hook names what it would remove, once.
- Then the manifest goes.

`wf-skills` (`scripts/wf-skills` of the plugin, also a `wf-skills` bin of the npm package):

| Command | What it does |
|---------|--------------|
| `wf-skills list [--json]` | Each bundled skill, its set, and what loads for its name: the plugin's (`served`), an unedited old copy (`copy`) or your own (`override`); your `learned-*` skills apart; changes nothing |
| `wf-skills diff <name>` | Your copy against the version this release ships |
| `wf-skills split <name>` | Move the text you only ADDED to your copy into `learned-<name>` and remove the copy (saved first); refuses, writing nothing, unless the diff is pure additions |
| `wf-skills update <name>…` | Remove your copy so the plugin's version loads; an edited copy is saved to `$STATE_DIR/skill-backups` first |
| `wf-skills migrate [--dry-run]` | The one-time move above; `--dry-run` lists it and changes nothing |
| `wf-skills remove [--state] [--dry-run]` | Remove every unedited copy an older release left and its manifest; see below |

`wf-skills add`, which installed a stack skill, is gone: every bundled skill is served already.

**Uninstalling.** `/plugin uninstall` removes the plugin's skills with the plugin. Three places stay:

- `~/.claude/workflow-state/` (`STATE_DIR`): sessions, the ledger and skill backups;
- `~/.claude/workflow-pool/` (`WF_POOL_DIR`): the pool state, its log and usage;
- `~/.claude/workflows/` (`WORKFLOW_DIR`): the engine creates it at its first start; `--state` removes it only while it is empty, so your own workflows are safe.

Run `wf-skills remove` **before** `/plugin uninstall`, since the command lives in the plugin:

- It removes the unedited copies an older release left in `~/.claude/skills/`, its manifest and the `.wf-*` staging directories an interrupted copy left. It never touches an edited copy, a `learned-*` skill or a skill the engine did not ship.
- `--dry-run` prints what it would do and changes nothing.
- The state and pool directories hold your ledger, so they stay unless you add `--state`.
- `--state` names them and removes them (end every Claude Code session first), the workflow directory too when it is empty.

## MCP Tools

All tools are registered under the `wf` server. Full tool prefix: `mcp__plugin_workflow_wf__`.

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `list` | List all available workflow definitions; a file that failed to load is listed under `BROKEN (did not load)` with the loader's reason | — |
| `start` | Start a workflow, return initial prompt; rules block whole once per context, one line after (`full: true`: whole) | `workflow`, `actor`, `parent_session_id`, `cwd`, `priority`, `context`, `reply`, `full`, `force` |
| `status` | Get current state, stack, transitions, context (values cut to 200 chars), history — of any session, incl. a finished child; with `key`, only that context value, whole | `session_id`, `key`, `full` |
| `transition` | Advance to next state (auto push/pop sub-workflows); `set` writes context keys first, in the same call; a revisit reply with the routes of the state just left says `TRANSITIONS: unchanged` | `session_id`, `transition`, `set`, `caller_session_id`, `force` + `reason` |
| `context_set` | Save key-value data in session context; the key a state's `delivers:` names, written at that state, is a DELIVERY (the answer says so, and warns of a live pool waiter or lease the session still owns) | `session_id`, `key`, `value` |
| `modify` | Runtime overlay — add/change/remove states and transitions (an `exec`/`fetch` state is refused) | `session_id`, `add_state`, `add_transition` |
| `create` | Create new workflow definition (saves YAML; an `exec`/`fetch` state is refused) | `name`, `definition`, `scope` |
| `delete` | Delete a workflow definition | `name`, `scope` |
| `abort` | Abort workflow, pop all stack frames | `session_id`, `caller_session_id`, `force`, `reason` |
| `sessions` | List all sessions (active first); `[STALE: …]` marks one whose state saw no engine call past its `stale_after` | `all` |
| `set_priority` | Set the priority level of a session and its descendants; re-rank their waiting pool entries (no preemption) | `session_id`, `level` |
| `pool_status` | The machine-wide pool: one line per lease and waiter (as `wf-run --status`) | — |
| `resume` | Continue a suspended session in this process (and own its sub-tree); finishes an exec state it stopped in; lists the sub-agents to wake; `force` takes a session whose recorded owner looks alive | `session_id`, `force?` |
| `suspended` | Suspended sessions of this project (or `all`) | `all` |
| `answer` | Record the owner's answer to a session at a human wait (`human:`): the queue line resumes before any pending one ([Queue](queue.md#human-waits)). With `session_id: cloud-<id>`, the answer to a cloud session's question ([Queue](queue.md#cloud-window)) | `session_id`, `route`, `text` |
| `link_agent` | Record the Agent-tool id (`a` and hex; anything else is refused) of the sub-agent driving a child session (named by the parent's `resume`) and the parent's state + visit (the parent's `status` marks it current or stale) | `session_id`, `agent_id`, `role?` (`driver` or another: see below) |
| `queue_next` | Admit the next tasks of a YAML task queue and set them running (§ Task queue) | `queue`, `file`, `dry_run`, `explain` |
| `queue_mark` | Move one task's status (`running` / `done` / `failed` / `released` / `promoted` / `shelved` / `dropped`; `retry` restarts a failed task; `dropped` closes any open line by decision and needs a `note`) | `queue`, `file`, `id`, `to`, `note`, `retry`, `force` |
| `queue_add` | Add a task (pending or backlog) to a queue, checked as a pick reads it | `queue`, `file`, `task`, `after_id`, `before_id` |
| `queue_add_batch` | Add several tasks in one write or none; `split` marks the running line they slice | `queue`, `file`, `lines`, `after_id`, `before_id`, `split` |
| `queue_edit` | Set / remove a task's fields, append a note to its `notes:` | `queue`, `file`, `id`, `set`, `append_note`, `from` |
| `queue_header` | Set a queue's `batch_size` (0 = pause) with its reason (with `until: "<TASK-ID> done"` the window is temporary: the engine restores it at that line's mark), and/or a run key, e.g. `reserve_slots` (a growing window names the session to wake) | `queue`, `file`, `batch_size`, `reason`, `until`, `archive_after_days`, `reserve_slots`, `exclusive_hold`, `overlap`, `base`, `land_test`, `record_file`, `land_branch`, `land_mode`, `merge_driver`, `record_merge`, `layout_check`, `sync_build`, `stale_task_after`, `starved_after`, `agent_ping_after`, `agent_parent_after` |

Notes on the tools above:

- `start`, `cwd`: an absolute existing dir — a sub-agent's worktree.
- `start`, `priority`: `low` / `normal` / `high` / `urgent`; default: the parent's level, else `normal`.
- `start`, `context`: a string map the session starts with; not `cwd`.
- `start`, `full: true`: the whole text, as a first reply gives it. The rules block of a `start` is whole once per context and one line after (same four rules); the state's prompt is not touched by it.
- `status`, `full: true`: everything. A repeat `status` of a session in the same context names the unchanged context keys and lists only the history after the last one; the state's prompt is always whole. `/clear`, `/compact` and a restart begin a new context, which gets everything again.
- `start`, `reply: "id"`: answer only `SESSION: <id> @ <state>`, no prompt or rules.
- `start`, `force: "<reason>"`: a second root. Without `parent_session_id`, a start in a process that already has an active root is refused, naming the root by workflow and state, never its id. A sub-agent never gets a root.
- When `entry` waits at `run_project`, starting its selected project workflow as a separate root is refused, even with `force`. Follow the entry prompt to `modify` it and transition `execute`, preserving its remaining steps. Child starts remain available.
- `start`: a workflow with `driver:` ends the answer with the driver's Agent call.
- `dispatcher:` opts a workflow into the dispatcher agent (bundled `batch`: `WF_DISPATCHER`). Until the agent is linked, `start`, `status`, and `transition` show its DRIVER handoff at `report`, `collect`, and `dispatch`. Main spawns, links, then wakes the agent so it can read its id and pass it as `actor` on task starts. See [the dispatcher agent](/queue#the-dispatcher-agent-dispatcher-opt-in). With the variable set to `module`, the plan pane module does that work in code and no agent runs ([module mode](/queue#module-mode-wf-dispatcher-module-opt-in)).
- `start` under a session a dispatcher agent drives: a second start of a `context.task` that already runs there is refused, even on concurrent calls. The refusal names the running session.
- `transition`: a call with a `caller_session_id` outside the caller's subtree is refused unless `force: true` with a `reason`. A `transition` naming no `caller_session_id` is not judged (the engine's own prompts step other sessions without one, and a step ends no one); the guard stops an agent that names itself.
- `transition`, `set`: `{key: value, ...}` written to the context BEFORE the move, in the given order, in the same call and the same write. The entered state's exec, prompt and templates see the keys, so a `context_set` + `transition` pair is one request. A numeric-looking key sorts first, as in any JS object.
  - Each key is written as `context_set` writes it: a `difficulty` outside 1..10 under a `model_table` is refused, and the table derives its keys.
  - The same holds for a dispatcher's `tasks`: an entry `ID=P driver=<id>` whose id is not the agent linked with role `driver` to task session P (a worker, say) is refused, and the error names the right id.
  - All or nothing. A refused key, a transition not available, the max-transitions refusal or a session waiting for its children writes none of it, and the error says which. A session whose orphaned exec the call adopts writes none either: the transition is not taken.
  - History and the event log get one `context_set` line per key (detail = the key), each before the `transition` line: what the same calls one by one leave, so no reader changes. Only the event log's `rescore` and `queue` events, derived from the context diff of one write, follow the `transition` event of that call instead of preceding it. Put `ask_parent` in a plain `context_set`: the move answers it.
  - The reply starts with `Context set: <keys>.`. `context_set` has no value size limit, so `set` has none. `context_set` itself is unchanged, and a call without `set` behaves as before.
- `abort`: its active descendants end with it; the cascade is logged to stderr with the caller and the session count. Refused for a root or a session with active descendants unless `caller_session_id` is the target or an ancestor of it, or `force: true` with a `reason`.
- `link_agent`: every agent linked stays on the session (`linked_agents`). Every call is recorded with its time, the parent's state and that state's stage (`agent_links`) for the ledger's spend, in total and per agent and stage (`spend.by_agent`).
- `link_agent` `role`: `driver` sets the session's `agent_id` or the nested campaign's link. Other roles (`worker`, `decider`, ...) preserve the current driver. A nested dispatcher link ends when the campaign returns to the parent workflow.
  - No role: the first agent linked is the driver; on a session of a `driver:` workflow a different agent linked later is a worker.
  - So the STALE, UNANSWERED and NEEDS-PARENT lines and a restart's wake name the driver.
  - The pool's context reading of a session is the latest `worker` link's agent, else `agent_id`.
