---
title: Getting started
description: Install the plugin, then use it two ways (one task, or a queue) and make a workflow of your own
---

# Getting started

## Quick Start

**Prerequisites.** Claude Code and Node.js 22 or newer. The plugin's hooks are node scripts (see [Hooks](/hooks#how-a-hook-runs)): no `sh`, `bash` or `jq` is needed, on Windows either. An `exec` state and `wf-run` run their command through `sh`; on Windows that is the `sh.exe` of the Git for Windows that Claude Code needs anyway, found with or without its `bin` directory on `PATH` ([Action States](/action-states)).

**A git install gets the latest release, built.** Claude Code never builds a plugin at install: it copies the files and installs the dependencies with install scripts off. `master` has no `build/` (it is gitignored), so this repository's marketplace takes the plugin from the repository's `release` branch, which the release workflow makes: `master`'s release commit plus the compiled `build/*.js`. A plain clone of `master` has no server until you run `npm run build`.

### From this repository (recommended)

The repository is its own marketplace (`.claude-plugin/marketplace.json`; its entry names the `release` branch, so the plugin is the built release, not the checkout):

```bash
/plugin marketplace add AxGord/claude-workflow
/plugin install workflow@claude-workflow
```

A local checkout is not read through this marketplace (its entry points at GitHub). Build it (`npm ci && npm run build`) and load it with `claude --plugin-dir /path/to/mcp-workflow-engine` (see "Manual" below; edit, then
`/reload-plugins`). Load it from a folder that IS the plugin, not through a symlink to it: the hooks module
(`hooks/plan-pane.tsx`) must resolve inside the marketplace folder.

### Refreshing an installed plugin

After a new release, run `claude plugin marketplace update claude-workflow` and
`claude plugin update workflow@claude-workflow`, then restart Claude Code. The
marketplace entry selects the GitHub release, not the local checkout. Claude Code
uses the declared version to detect an update, so unreleased checkout changes do
not refresh a same-version cached install. For development, use `--plugin-dir`
as above.

If the release source contains the fix but the installed cache still has the same
version, updating can report it is current without replacing the cache. To refresh
the user-scope installation, run:

```bash
claude plugin marketplace update claude-workflow
claude plugin uninstall workflow@claude-workflow --scope user --keep-data
claude plugin install workflow@claude-workflow --scope user
```

Restart Claude Code afterwards. This reinstalls from the marketplace's configured
source; it cannot install unreleased changes from the checkout when that source
points at GitHub. Use the actual installation scope if it differs from `user`.

A registered hook whose script is missing passes quietly. This avoids an exit 127,
but that hook provides no protection until the correct plugin copy is loaded.
Confirm the tool read gate works before removing any project-specific gate.

### From Community Plugins

The plugin is also listed in the [claude-plugins-community](https://github.com/anthropics/claude-plugins-community/) catalog (`workflow@claude-community`), but the catalog may serve an older version: its entry is pinned to 0.1.11, which has no `build/`, so the server does not start. Use this repository's marketplace above until the pin is bumped.

### From npm

Create a `marketplace.json` and add it as a source, or install directly:

```bash
# 1. Add a marketplace with this plugin
/plugin marketplace add <marketplace-with-workflow>

# 2. Install
/plugin install workflow@<marketplace-name>
```

See [Creating a marketplace](https://code.claude.com/docs/en/plugin-marketplaces) for how to set up an npm-based marketplace with this plugin:

```json
{
  "name": "workflow",
  "source": { "source": "npm", "package": "claude-mcp-workflow" }
}
```

### Manual (for development)

```bash
git clone https://github.com/AxGord/claude-workflow.git
cd claude-workflow
npm install
npm run build
claude --plugin-dir ./
```

`--plugin-dir` loads the checkout for that one session. To keep it for every session, point Claude Code at the checkout in `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "<absolute path of the checkout>" } }
```

- Disable the marketplace copy of the plugin (`claude plugin disable workflow@claude-workflow`, or whichever marketplace you installed `workflow` from), or two `workflow` plugins load. `claude plugin list` then shows `workflow@inline` with `Path:` set to the checkout, loaded.
- Run `npm ci && npm run build` after pulling; the checkout must have `build/`. After an edit, `/reload-plugins`.
- Do not add the checkout as a directory marketplace. Its `.claude-plugin/marketplace.json` names the `release` branch on GitHub, so after a restart Claude Code falls back to the copy in `~/.claude/plugins/cache/`: the server runs old code and every live session answers `Workflow "<name>" not found`. A symlink of the checkout inside another directory marketplace fails to load (`Path escapes plugin directory`).

### Install channels

Supported sources:

- **this repository**: installs the `release` branch, which carries `build/` (the community catalog may serve an older version);
- the **npm package** (`claude-mcp-workflow`);
- a **development checkout** you built: `claude --plugin-dir` for one session, `CLAUDE_CODE_PLUGIN_DIRS` in the user settings for every session.

A marketplace entry that points at `master` of the git repository is not supported: `build/` is gitignored there, so the install would have no compiled MCP server. Point it at the `release` branch (`{ "source": "github", "repo": "AxGord/claude-workflow", "ref": "release" }`) or at a tag `v<version>`.

### Uninstall

Run `wf-skills remove` (`scripts/wf-skills` of the plugin; see "The `wf-*` commands" below), then `/plugin uninstall workflow`. The plugin serves its skills itself, so they go with it; its state in `~/.claude/workflow-state/` and `~/.claude/workflow-pool/` stays. `wf-skills remove` takes out the unedited skill copies an older release left in `~/.claude/skills/`, `--state` the two state directories, `--dry-run` shows what it would do. Details: [Updating and removing the skills](/concepts#updating-and-removing-the-skills).

### The `wf-*` commands

`wf-skills`, `wf-queue`, `wf-curator`, `wf-routing-census`, `wf-run`, `wf-trust`, `wf-validate` and `wf-orphans` are not on your `PATH` after a plugin install. Run one as `<plugin dir>/scripts/wf-skills` (for a local checkout that is the checkout; `claude plugin list` shows it as `Read from:`), or link them once; the scripts follow the link to find `build/`:

```bash
for c in wf-skills wf-queue wf-curator wf-routing-census wf-run wf-trust wf-validate wf-orphans; do ln -s "<plugin dir>/scripts/$c" ~/.local/bin/$c; done
```

`npm install -g claude-mcp-workflow` puts them on the `PATH` instead.

### `wf-validate`

**`wf-validate [--project <dir>] [<file.yaml | dir>...]`** checks that workflow files still load,
with no session and no server running. The default target is `.claude/workflows`. Use it as a
pre-commit or gate step for projects that track their workflow files.

Add **`--routes`** to check resolved workflows for paths from a nonzero exec exit to a reader of
a key that exec writes only on exit 0. Findings exit 1. Repeat `--allow-route <id>` for intentional
reads, using the bracketed IDs in the report. An allowance with no matching finding fails the
check. See [Route checking](./workflow-yaml.md#route-checking) for the limits of the walk.

**`wf-validate --exec-state <file.yaml> <state> --fixture <file.json>`** explicitly runs one
foreground exec with fixture inputs and reports JSON. Set `env.WF_PLUGIN_ROOT` in the fixture
to substitute scripts invoked through the plugin root. Projects can assert the output, next
declared state and context writes. See [Testing one exec state](./action-states.md#testing-one-exec-state).

**`wf-validate --convert-model-table <file>...`** migrates old model rows and Codex bands to
difficulty ranges. It rewrites workflow YAML and JSON in place, including a JSON workflow named
`settings.json`. Pass each existing project settings file (`.claude/workflows/settings.json` or
`settings.local.json` beside it) before restarting the engine. The converter replaces those
settings documents with YAML.

- The default validation target is `.claude/workflows` of the current directory. Validation and the
  server's loader skip `pool-gate.yaml`. They skip `settings.yaml` and `settings.local.yaml` in
  project workflow directories and treat those filenames as workflows in the global directory.
- It uses the server's loader and prints `ok <name>` or `fail <file>: <the loader's reason>` per file.
- Every tier checks the resolved YAML alone. Add `--project <dir>` to check the selected project's settings overrides against the same file.
- A reference the server only warns about at start (a `sub_workflow` or a required skill that is not there) is a `warn` line and does not change the result.
- Exit 0 when every file loads (a directory that does not exist is a note, also 0), 1 when a file does not load, 2 on a bad argument.
- Validation reads workflow files and checks `exec` and `fetch` states without running them.

**`wf-orphans <worktree>`** lists the processes still alive inside a worktree: a server, a watcher, a test runner or a detached `nohup` command a worker left behind. Call it from the check or report state of a task flow and refuse to end while it exits 1.

- A process is listed when its working directory is the worktree or below it, or its command line names a path inside it. A sibling that only shares the name as a prefix (`<worktree>-browsers`, `<worktree>.log`) is not inside.
- One line per process, `pid <n> cwd|cmd <command>`, and exit 1. Exit 0 when nothing is alive there, 2 on a bad argument or a path that is not a directory.
- The caller's own chain is never listed: the process itself, its ancestors (the exec's shell, the engine, a worker's shell) and what it started to read the process table. Zombies are skipped.
- It reads `ps` and the working directories (`/proc` on Linux, `lsof` on macOS) and signals nothing: stopping a process stays the caller's.
- On Windows it reads the process table through PowerShell (`Win32_Process`) and each working directory from the process's own memory. A process of another user, or a protected one, has no readable directory and is listed by its command line only (`cmd`).

## Recommended CLAUDE.md Snippet

The engine only helps when the agent actually starts a workflow. Add this to your `~/.claude/CLAUDE.md`, once; after it every conversation begins inside the engine, with nothing for you to type:

```markdown
- **ALWAYS** start every conversation by calling `mcp__plugin_workflow_wf__start()` (no arguments) before doing anything else, including answering the user
  - **EXCEPTION**: If you are a sub-agent spawned by the Task tool, do NOT call `start()` without arguments — the parent agent manages the workflow session. Follow the start instructions from the parent's preamble instead
```

## Mode 1 — one task at a time

With the snippet, `start()` with no arguments opens the bundled `entry` workflow (named `master` in earlier releases; the old name still works, deprecated). It does no work: it reads your message and routes to the workflow that fits (`bug-fix`, `coding`, `new-feature`, `explore`, `planning`, `code-review`, ... — the table in [Concepts](/concepts#bundled-workflows)). From then on the agent gets one prompt per step and moves on by calling `transition`.

What happened in a scratch project, on the message "the login page crashes with a null error when the password is empty":

1. The agent called `start()`. The answer began `SESSION: e1477cd2` / `entry @ route` and carried the routing prompt (the routing rules and the list of the workflows).
2. It chose `bug_fix` (a concrete symptom is a bug), and one `transition` later the answer was the first prompt of `bug-fix`: `[0] entry @ run_bug_fix (waiting)`, `[1] bug-fix @ classify ← ACTIVE`, "Classify the bug before proceeding", with the transitions it may take (`visual`, `logic`).

You see this as the agent's own messages; the session also shows in the plan pane (`/wf-plan`, its Sessions tab is the tree of `entry` → `bug-fix`) and on the dashboard at `http://localhost:3100` (a live map of the workflow, the current state highlighted). See [Dashboard and plan pane](/dashboard). The route and the two answers above are the real output of a scratch run; the pane and the dashboard were not looked at for this page.

To pick the workflow yourself, name it: ask "run the bug-fix workflow on this", or have the agent call `start({ workflow: "bug-fix" })`. A workflow of your own (below) is also listed in `entry`'s routing prompt as a project workflow, so a message that matches its description starts it.

## Mode 2 — a queue of tasks

When there are many independent tasks, write them to a queue instead of working one by one. A queue is a YAML file, `.claude/batch/<name>.yaml`.

The bundled `batch` workflow (entry routes a "do all of these" message to it, or ask for it by name):

- admits lines into a window;
- starts one `batch-task` session per line, each run by a cheap driver agent that has a worker and a reviewer do the work in a worktree and lands the result;
- re-picks every time a slot frees.

A minimal queue (add the lines by asking the agent, which calls `queue_add`, or with `wf-queue --queue demo --add '<YAML mapping>'`; the first add creates the file):

```yaml
batch_size: 2                 # how many tasks run at once
reason: two at once
tasks:
  - id: T1
    status: pending
    difficulty: 3             # 1-10, required on a pending line: it picks the agents' model and effort
    touches: [ src/login ]    # lines whose touches overlap never run together
    text: |-
      Fix the null error when the password is empty (login page).
  - id: T2
    status: pending
    difficulty: 2
    touches: [ docs/login.md ]
    text: |-
      Document the password rules in docs/login.md.
  - id: T3
    status: pending
    difficulty: 4
    after: [ T1 ]             # starts only when T1 is done
    touches: [ test/login ]
    text: |-
      Add a test for the empty password.
```

The engine also writes `added`, `base` and `text_hash` on every line it adds. `wf-queue --queue demo --dry-run --explain` shows what a pick would do without starting anything; on this file it printed:

- `T1` and `T2` as admitted;
- `T3: window full` (with `batch_size: 5` it reads `T3: after: T1 (pending)`);
- the summary `batch_size 2, running 0, pending 3, admitted 2 (dry run)`.

To run it, ask the agent to run the queue (`start({ workflow: "batch" })`); its `plan_queue` step resumes a queue that has pending lines. Everything else — priorities, `owner:`, the model table, drivers, the plan pane's Plan tab — is in [Task queue and dispatch](/queue).

Checked for this page: the add and the dry-run pick above. Not re-run: a whole dispatch (worktrees, drivers, land), which [Task queue and dispatch](/queue) describes.

## Your own workflow

A project with its own procedure can have its own workflow. There are two paths.

### Ask the agent

The agent loads the bundled `wf-yaml-authoring` skill (the reference for the YAML format) and writes the file. Say what the process is, in your words:

> Make me a workflow for releasing my small npm library: run the tests, bump the version, build, then ask me before publishing. Save it for this project.

What this produced in a scratch project (the engine built from this repository; the skill was the project's own `.claude/skills/workflow-authoring`, the name the bundled skill had then; it is now `wf-yaml-authoring`):

1. The agent loaded `workflow-authoring`.
2. It tried to write `.claude/workflows/release.yaml` with the Write tool (denied: the run was headless).
3. It saved the file with the engine's `create` tool (`scope: "project"`), which answered `Workflow "release" created at <project>/.claude/workflows/release.yaml`.

The file has 14 states; its start and the confirmation step:

```yaml
name: release
description: "Release the npm library: test, bump version, build, confirm with
  the user, publish"
initial: choose_bump
max_transitions: 30
states:
  choose_bump:
    prompt: "Ask the user which version bump to release: patch, minor or major. Then
      store the answer with the workflow context_set tool as key `bump` (exactly
      one of: patch, minor, major) and transition to `continue`."
    transitions:
      continue: run_tests
  run_tests:
    type: exec
    command: npm test
    timeout: 600000
    on_timeout: tests_failed
    on_success: bump_version
    on_error: tests_failed
  # ... bump_version and build (exec), a failure prompt after each ...
  confirm_publish:
    prompt: Tests passed, version is now {{context.new_version}}, build succeeded.
      Ask the user explicitly whether to publish to npm now. Transition
      `publish` only on a clear yes; otherwise `cancel`.
    transitions:
      publish: publish
      cancel: cancelled
  publish:
    type: exec
    command: npm publish
    timeout: 120000
    on_timeout: publish_failed
    on_success: published
    on_error: publish_failed
  # ... publish_failed, cancelled, published, finish and failed ...
```

The engine's own loader accepted it (a `Loader` over the bundled templates plus that directory: 22 workflows, `release` among the project's own), and a later `start()` in the same project listed it in `entry`'s routing prompt (`Available workflows: - release — Release the npm library: ...`).

Not checked: running `release` itself (its `npm` steps need a real package), and what an interactive session shows when the Write tool asks for permission.

Read what the agent wrote before you rely on it: the agent's own summary said the build runs after `npm version`, so a failed build leaves the bump commit and tag in place.

### Write the YAML by hand

About ten minutes, once the plugin is installed and Claude Code restarted.

1. Create `.claude/workflows/hello.yaml` in your project:

```yaml
name: hello
description: "Plan, do, finish"
initial: plan

states:
  plan:
    prompt: "List the steps for the task in two lines."
    transitions:
      go: do

  do:
    prompt: "Do the steps, then report what changed."
    transitions:
      done: finish

  finish:
    terminal: true
    outcome: complete
```

2. In Claude Code ask the agent to run it: it calls `start` with `workflow: "hello"` and gets the prompt of `plan`.
3. When a step is done the agent calls `transition` with the session id and a name from that state's `transitions` (`go`, then `done`); each call returns the next prompt, and the last state ends the session. A transition the state does not list is refused.
4. Open `http://localhost:3100` (the dashboard): the session appears with its current state, and the workflow as a graph. The agent can also call `status` to read it back at any time.

From here: [Workflow YAML](/workflow-yaml) for the format, [Action states](/action-states) for steps the engine runs itself.

## Recommended Permissions

Auto-allow the workflow tools so the agent is not interrupted with a permission prompt on every transition. In `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__plugin_workflow_wf__list",
      "mcp__plugin_workflow_wf__start",
      "mcp__plugin_workflow_wf__status",
      "mcp__plugin_workflow_wf__transition",
      "mcp__plugin_workflow_wf__context_set",
      "mcp__plugin_workflow_wf__sessions"
    ]
  }
}
```

`modify`, `create` and `delete` are deliberately **not** allowlisted either: they change what the engine runs (`delete` removes a workflow file, `create` writes one, `modify` rewrites a live session's graph), so each keeps its confirmation prompt. The engine adds its own guard on top: neither `modify` nor `create` accepts an `exec` or `fetch` state at all, so an agent cannot get a shell command or an HTTP request run through the engine, whatever the permission rules say.

`abort` is deliberately **not** allowlisted: sub-agents inherit permissions, and an auto-allowed `abort` would let a sub-agent silently kill its parent's session. Keep it behind a manual prompt. The engine adds its own guard: an `abort` of a root, or of a session with active descendants, is refused unless the call names `caller_session_id` (its own session, an ancestor of the target) or passes `force: true` with a `reason`.

## Trusting project workflows

An `exec` state runs a shell command as you the moment a session enters it, so a workflow file that comes with a project (a cloned repository's `.claude/workflows/`) runs its `exec` and `fetch` states only in a project you trust.

The engine does not ask you again: it takes the answer you already gave Claude Code. After you accept Claude Code's "trust this folder" question for a project, Claude Code itself runs that project's hooks (`.claude/settings.json`) as shell commands, so the project's workflows add nothing an attacker would not already have.

What you have to do:

- **Bundled workflows, your own `~/.claude/workflows/`, a project file with prompt states only:** nothing.
- **A folder you already trusted in Claude Code:** nothing. An edited workflow file keeps working; no approval after an edit.
- **A fresh clone:** open the folder in Claude Code and accept its trust question. A running engine notices the answer on its next read.
- **A folder Claude Code never asked about** (headless `claude -p`, say): approve the project directory once yourself, in a terminal.
  The engine prints that command (in `list`, `start` and the refusal) with the full path of the script: `<plugin dir>/scripts/wf-trust <project>`.
  A plugin install puts no `wf-trust` on your `PATH`, so copy the line as printed.

```sh
wf-trust /path/to/project        # (or <plugin dir>/scripts/wf-trust /path/to/project) shows each command, asks, trusts the project directory on a typed "yes"
wf-trust /path/to/project/.claude/workflows/deploy.yaml   # one file's exact content (its sha256) instead
                                 # (a project's `.claude/workflows/recon-facts` script is listed and approved the same way)
wf-trust --list                  # what is approved (projects and files)
wf-trust --check <file>          # exit 0 when a project script (the recon's facts hook) may run, else 1 and why
wf-trust --revoke <project dir | hash prefix>   # withdraw one
```

Until a project is trusted its file with exec/fetch states is left out of the load (a bundled workflow of the same name, `entry` for one, runs instead), and `list` and `start` say so in one sentence naming the project and both ways to fix it.

How the engine reads Claude Code's answer:

- The flag `projects[<project path>].hasTrustDialogAccepted` in Claude Code's user config, `$CLAUDE_CONFIG_DIR/.claude.json` (default `~/.claude.json`). It reads that one flag and never writes the file.
- A trusted folder covers the folders below it up to the git root of their repository.
- A worktree counts as its main checkout, but only when its `.git` pointer and the main checkout's record of it agree (a cloned repository cannot borrow another project's trust by naming its `.git`), and `wf-trust` in a worktree records the main checkout.
- The home directory's answer holds for one session only, so it covers nothing.
- A missing file, entry or flag, an unreadable or malformed file, or `CLAUDE_CODE_IGNORE_PERSISTED_TRUST` all mean "not trusted", and then `wf-trust` is the way.
- The flag is an internal record of Claude Code, not a documented interface: if a Claude Code release renames it, the engine falls back to `wf-trust` instead of trusting anything.

`wf-trust` is `scripts/wf-trust` of the plugin (also a `wf-trust` bin of the npm package); the lines above write the bare name, the engine's own messages write the full path, so they run without a link (see "The `wf-*` commands").

It refuses to run without a terminal, so an agent cannot approve for you; no MCP tool of the engine can. Its record is `$STATE_DIR/trusted-workflows.json` (default `~/.claude/workflow-state/`): a running server picks it up on its next read, and per-file approvals of an earlier version keep working. A session already running keeps the definition it started with.

**Strict mode.** For those who want to approve each file's exact content regardless of the folder answer, set `WF_TRUST_STRICT=1` in the environment of the server. Then neither Claude Code's trust nor a project approval counts: a file loads only after `wf-trust` approved its sha256 (`wf-trust <project>` records each file's hash), and an edited file asks again.

`modify` and `create` refuse `exec` and `fetch` states in every mode: an agent cannot get a command run through the engine.

### What consent does and does not protect against

Consent protects against a workflow that **arrives** with a project you have not trusted: a cloned repository's `.claude/workflows/`. It is not a sandbox around your own agent. What your agent may run is the business of Claude Code's permissions, and note that an `exec` state is run by the engine's server, not by Claude Code, so Claude Code does not prompt for its command: the files that decide what runs are the ones to watch.

Two of them are guarded. The plugin's PreToolUse hook (`hooks/trust-write-gate.mjs`) denies (`trust_gate: deny`, the default; `trust_gate: ask` in `.claude/workflows/settings.yaml` asks you instead) an agent's `Write`, `Edit`, `MultiEdit` or `NotebookEdit`, or a Bash command, writes

- the trust record `$STATE_DIR/trusted-workflows.json` (the reason names the file and `wf-trust`), or
- the global workflows directory (`~/.claude/workflows/`, or `$WORKFLOW_DIR`) itself,
  any `.yaml` or `.yml` file there, and either legacy project settings JSON file. The engine runs
  global workflow `exec` states without a consent step.

Reading either stays free (`Read`, `cat`, `ls`, `cp` out of the directory), with one exception below, and `wf-trust` run by you in a terminal is not a tool call, so it is not asked. The paths come from the same `STATE_DIR` and `WORKFLOW_DIR` the engine reads.

On Windows a file has many spellings, and the guards read them as one: `C:\work\x`, `C:/work/x`, `c:\WORK\x` (NTFS ignores case) and `/c/work/x`, the form Git Bash gives a command. A `~` or `$HOME` that Git Bash expands to the `/c/...` form counts too. The same holds for the queue-file, memory and read-only guards below.

In a Bash command the hook catches:

- a redirect onto the path, spaced or glued to a word (`echo hi>file`);
- `cp`, `install`, `ln` or `rsync` with it as the destination;
- `mv`, `rm`, `tee`, `touch`, `truncate`, `dd of=` or `sed -i` with it as an operand;
- an interpreter's inline code (`node -e`, `python -c`, `awk`) that names it, and the body of `sh -c`;
- a relative path after a `cd` or `pushd` to a literal directory, and a command behind `then`, `do`, `!` or `{`.

The interpreter rule asks even when the code only reads the file (`awk '{print}' file`, `node -e` with `readFileSync`): the hook cannot tell. A heredoc body counts only when a shell or an interpreter reads it.

It is a speed bump for a confused agent, not a barrier. Not caught: a path built at run time (a variable the hook cannot see, a glob, a split string, a `cd` to such a path), a script file that writes it, a move of a parent directory. In a permission mode that never asks, what happens to an `ask` is Claude Code's decision; do not rely on the hook there.

One known limit is not closed: an agent's Bash can satisfy `wf-trust`'s terminal check through a program that fakes a terminal (`echo yes | script -q /dev/null wf-trust <project>`). It needs a Bash command your permission mode already lets the agent run, and a hook cannot enumerate every wrapper that fakes a terminal.

### Memory write gate (opt-in)

Memory is the last row of the [placement table](https://github.com/AxGord/claude-workflow/blob/master/templates/skills/knowledge-placement/SKILL.md): a lesson goes to a check, a workflow, a skill, a doc or a decision first. A project can make the agent say why none of them fits. In `.claude/workflows/settings.yaml` at the project root, set

```yaml
memory_write_gate: deny
```

`deny` refuses, `ask` asks you. Absent, the key does nothing: no project is gated unless it opts in. The setting is read from the project of the session's working directory (a worktree resolves to its main checkout).

With it on, the PreToolUse hook `hooks/knowledge-write-gate.mjs` stops a call that creates a new `.md` file under `~/.claude/projects/*/memory/` (`$CLAUDE_CONFIG_DIR/projects` when set) unless its frontmatter has `why-memory: 7 <why no row 1-6 fits>` or `why-memory: 6 <the map line naming memory as the owner-call home>`. The reason lists the table's seven rows.

- **Not gated:** an edit of an existing file (an index line of `MEMORY.md` included), a new file with no lower-case letter in its name (an index), a file that is not `.md`, and a write to `~/.claude/skills`.
- **Bash:** the same command walk as the trust gate (redirects, `cp`, `mv`, `tee`, `touch`, interpreters, `sh -c`). A command passes only when its own text carries the `why-memory:` line. In `deny` mode that includes a rename or copy into memory (`mv memory/a.md memory/b.md`, `cp` of a file that already holds the line): it is refused unless the command text carries the line.
- **Limits:** a speed bump, not a barrier. A path built at run time is not seen. The model's own `Write` to the directory reaches the hook; whether a background memory extraction of Claude Code does is not known, so the curator's memory review is the backstop.

A new hook needs a Claude Code restart.

### Agent cap (opt-in)

Nothing but this setting bounds how many agents one session starts: a fan-out prompt can start one per file, and an agent that spawns its own helpers multiplies that (the queue window caps only admitted lines). A project can cap it in `.claude/workflows/settings.yaml` at the project root.

```yaml
agents:
  max_live: 4
```

Absent, the key does nothing: no spawn is refused. A positive whole number is the most agents of one session that may be live at once, nested spawns included. The setting is read from the project of the session's working directory (a worktree resolves to its main checkout).

With it on, the PreToolUse hook `hooks/agent-cap-gate.mjs` refuses an `Agent` call past the cap. The refusal names the cap and the setting and tells the agent to wait for a running agent to finish and put the rest into the next wave.

- **In a queue:** the cap counts the dispatcher, every driver and every parent waiting on its child. A queue needs `max_live` above the dispatcher plus the window times the nesting depth (driver, worker, reviewer); below that every driver's spawn is refused, the live agents are the other waiting drivers, and the queue stalls until a silent agent expires.
- **Live:** an agent counts from the moment its spawn passed the hook until it passes the [subagent stop gate](/hooks#subagent-stop-gate). Background agents count. The count is per session: an agent's own spawns share its session, so they count toward the same cap.
- **No leaks:** an agent that died with no stop event stops counting after an hour of silence (its own transcript not written); a spawn that another hook or a permission prompt refused, after two minutes.
- **Counted from the setting on:** agents started before the key was set are not counted.
- **Bundled workflows:** `coding`, `bug-fix` and `code-review` launch at most the room left under the cap per wave (the agent running the state holds a slot; 4 unit agents, one per independent file or coupled group, or 8 review batches when it is unset). A refused spawn goes into the next wave, never skipped.

The hook decides only and never rewrites the call. Without a build, or on an unreadable settings file, the call passes with one stderr line. A new hook needs a Claude Code restart.

### Tool read gate

The project language menu adds a gate command when a language tool on PATH supports one. For example, a Haxe project can show `hx: 912 files (gate: apq gate-hook) (apq OK)`. The availability marker still guides skill selection.

A tool listed in `scripts/language-tools.sh` advertises the capability by returning exit 0 from `gate-hook --probe`. The probe should finish quickly and work in any directory. The hook then runs the tool's `gate-hook` command with the original hook JSON on stdin. The tool uses the payload's `cwd` to decide whether its rules apply.

On Windows a tool is found by its `PATHEXT` extensions first, so npm's `.cmd` runs, not the sh shim beside it. A tool on `PATH` whose probe cannot be launched is named in one stderr line, with the error. A tool that runs and has no gate stays silent.

The command exits 0 and prints its hook answer JSON. For a refusal, use `hookSpecificOutput` with `hookEventName: "PreToolUse"`, `permissionDecision: "deny"` and a `permissionDecisionReason` that tells the agent what to do. For a note, use `additionalContext`. The engine discards an answer with `updatedInput`. If several tools answer, a denial takes precedence and their context notes are combined.

An empty answer or `{}` passes. An invalid answer, a nonzero exit, or an exit 0 with empty stdout and a stderr message leaves the call open for the other gates and produces one diagnostic. For a stderr-only failure the diagnostic includes the first stderr line.

`hooks/tool-gate.mjs` handles Bash, the Grep tool and SubagentStart in Claude Code. Codex uses the same delegate for Bash. On a Bash call, the hook checks the whole payload, including cwd, for a registered extension or a grep-family word. An unrelated payload starts neither a tool probe nor the gate. A matching payload starts the gate only when a tool advertises one.

For example, apq owns the Haxe read policy. In a Haxe project it can refuse `grep x src/Example.hx` with an apq replacement, guide the agent toward `--limit N` after an apq query, or suggest loading the apq skill at SubagentStart. Use the command in the tool's refusal.

Restart Claude Code to load the renamed hook.

### `sed` on a `.claude` file

Claude Code takes a `sed` script for read-only only with `-n` and line prints (`p`, `3p`, `1,5p`, joined by `;`), or when it is empty. Any other script on a file of a `.claude` folder asks the user to edit a sensitive file, and no allow rule helps. An agent reading its own saved output met that.

`hooks/sed-gate.mjs` denies such a Bash call, from a sub-agent or the main conversation, and names what runs: the Read tool, `tail -n +N`, `sed -n 'N,Mp'`, Grep, or `sed` with the file on stdin. It never allows anything.

It follows symlinks, `cd`, `~`, `$HOME` and variables assigned in the same command. It leaves alone a file or a whole script that only the run can tell, `.claude/worktrees/`, `sed -i` and a redirect into a `.claude` file: a real edit keeps its question.

A new hook needs a Claude Code restart.

### Uncommitted work guard

`hooks/git-tree-gate.mjs` reads every Bash call that runs `git` and judges it by the tree at that moment. It is on by default. A clean tree, or a path with no change, passes in silence.

**Loss.** These are refused when they would discard content that stands nowhere else:

- `git restore <path>`, `git checkout -- <path>`, `git checkout .`
- `git reset --hard`, `git checkout -f`, `git switch -f`
- `git clean -f` (untracked files; with `-x` or `-X` the ignored ones too)
- `git stash drop` and `git stash clear`

The refusal shows what would go and how to save it. Save it as a separate call, then repeat the command.

Content counts as kept when the index, `HEAD` or the source of a restore holds it, or a stash entry does. A patch counts when written by the command the refusal prints. A dropped stash entry counts when a branch or tag holds it, or its files are in the tree again.

**Sweep.** These are refused when they would take changes that were there before the session:

- `git add -A`, `git add .`, `git add -u`, `git add <directory>`
- `git commit -a`, `git commit <directory>`, and a plain `git commit` of such an index

Add your own files by name. A file added by its own path is taken as the session's choice.

**Whose a change is:**

| Change | Verdict |
|---|---|
| Dirty at the session's start, or not modified since it | not the session's: refused |
| Touched by the session's `Write` or `Edit`, clean before | the session's: passes |
| Anything in a worktree or repository made after the start | the session's: passes |
| Changed since the start by something else | unknown: passes with a warning |
| No record of the session's start | unknown: passes with a warning |

A warning goes into the agent's context and never stops the call. A file that was dirty before the session stays refused after the session edits it: it holds both.

A target only the run can tell (`git add "$F"`, `git checkout "$B"`, `git stash drop "$X"`) warns at most. It is silent when the tree holds nothing the call could take or drop.

The sweep half passes a command that names its own index (`GIT_INDEX_FILE=…`): the index of the tree is not written.

**Switch it off** per project in `.claude/workflows/settings.yaml`:

```yaml
git_tree_gate: off
```

Or set the halves apart. Each takes `deny` (the default), `warn` or `off`:

```yaml
git_tree_gate:
  discard: deny   # loss
  foreign: warn   # sweep
```

**Limits.** It guards a confused agent, not an adversary. It does not see a git alias, a command built at run time, git started by a script, or a change made earlier in the same command line. A linked worktree created after the session started counts as the session's own, whoever created it.

The session record lives in `$STATE_DIR/git-gate/` and is removed after 30 days without a write. A new hook needs a Claude Code restart.

### Failed `cd` guard

A `cd` to a missing directory fails and leaves the shell where it was. What the command runs next works there, so a relative path writes into the wrong tree and reports success.

`hooks/cd-chain-gate.mjs` refuses such a Bash call, on by default. It follows the operators after the `cd`:

| Command, `gone` missing | Verdict |
|---|---|
| `cd gone; rm a` or on two lines | refused |
| `cd gone && make; git add -A` | refused: `git add` runs |
| `cd gone && rm a` | passes: nothing runs |
| `cd gone \|\| exit 1; rm a` | passes |
| `cd gone && make; echo "exit $?"` | passes: it only reports |
| `cd gone && server & client` | passes: a background list moves nothing |

`set -e` counts as a stop where the shell would stop. A redirect or a `$(…)` in the reporting command does not count as only reporting.

**Not judged:** a target only the run can tell (`"$D"`, a glob), and a `cd` that is a condition or part of a pipeline.

**Made by the command:** a directory an earlier part may create passes. It names it, clones or unpacks, or makes it under a name such as `$P/$k` in a loop. A `sh -c` text or a shell's heredoc counts what the outer command made.

A relative `cd` after a build or a script (`npm run build; cd dist`) passes too.

A `cd` into another tree that exists is not refused: `cd <worktree> && …` is how a worker runs.

**Switch it off** per project in `.claude/workflows/settings.yaml`:

```yaml
cd_chain_gate: off   # or warn; deny is the default
```

A new hook needs a Claude Code restart.

## Heavy commands share one thread pool

Builds and test suites from every session on the machine go through one thread pool, so several agents working at once queue for threads instead of choking the machine:

- `wf-run -- <command>` takes a lease first;
- `wf-codex` leases a Codex account. See the selected account and reason in `status`,
  `pool_status` or the pane's Pool tab.
  - It takes the first free eligible account in its configured chain. When all eligible accounts
    are busy, it waits for the first one to free. Accounts that reported a usage limit in this
    attempt stay out of the running.
  - Each account leases one worker at a time, even while the worker waits for pool threads.
    Codex shares credentials and a model cache across launches in one home.
  - In wait mode, a lease timeout uses one attempt for each eligible account. The pool waits
    again for accounts with attempts left.
- an `exec` state asks with `resource:`;
- a project can mark commands for the pool gate so an agent's own heavy Bash call goes through it too.

Nothing to set up; the budget defaults to the performance cores minus two. [Thread pool](/pool) shows a real recorded window of it, live, and explains leases, priority, locks and backfill in plain language.

## Configuration

### Codex service tiers

Set `service_tier` on a Codex workflow row or on an object entry in `codex.default_bands`
or `codex.stage_bands` in project settings. Use the ID in the account's
`models_cache.json` under the selected model's `service_tiers[].id`.

```yaml
codex:
  accounts:
    worker: ~/.codex-worker
  default_bands:
    1-10: { model: gpt-6.2-sol, effort: high, account: worker, service_tier: priority }
```

`wf-codex` passes the tier with `-c service_tier="priority"`. If the selected account's
cache cannot confirm support, the launcher warns and still passes the tier because
the cache may be stale. The usage line records the tier passed on each run, and
`status` lists configured tiers by stage and account.

In the default `claude` mode, an explicit workflow row still launches when a readable
cache omits the model. Configured band chains and `wait` mode filter accounts by
cached model availability. See [Codex bands](/queue#the-engine-s-default-codex-rows)
for chains and per-stage overrides.

| Variable | Default | Purpose |
|----------|---------|---------|
| `WORKFLOW_DIR` | `~/.claude/workflows/` | Global workflow YAML directory |
| `STATE_DIR` | `~/.claude/workflow-state/` | Session JSON persistence (also `exec/`: foreground exec output and exit codes). Falls back to `WF_STATE_DIR` when unset. |
| `WF_TRUST_STRICT` | off | `1`: a project file's exec/fetch states load only after `wf-trust` approved that file's exact content; Claude Code's folder trust and project approvals no longer count ([Trusting project workflows](#trusting-project-workflows)) |
| `WF_SUSPENDED_TTL_DAYS` | `7` | A suspended session nobody resumed for this long is abandoned at server start |
| `WF_DISPATCHER` | unset | Experimental. Set (not empty, `0`, `false`, `off`, `no`): `start` of `batch` answers with a dispatcher agent's call ([Queue](/queue#the-dispatcher-agent-dispatcher-opt-in)); needs `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=4`. `module`: no dispatcher agent, the plan pane module dispatches while main's window is open ([Module mode](/queue#module-mode-wf-dispatcher-module-opt-in)) |
| `DASHBOARD_PORT` | `3100` | Web dashboard HTTP port |
| `DASHBOARD_HOST` | `127.0.0.1` | Web dashboard bind address |
