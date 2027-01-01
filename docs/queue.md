---
title: Task queue and dispatch
description: The queue file, the picker, the model table and the task driver
---

# Task queue and dispatch

### Task queue — `batch`, `queue_next`, `queue_add`, `wf-queue`

**Which queue**

- Every queue tool and `wf-queue` takes an optional `queue` NAME beside `file`.
- Neither = the project's default `.claude/batch/queue.yaml`; `queue: "<name>"` = `.claude/batch/<name>.yaml`; a full `file` path (a queue of another repo) still works.
- The project is the git root of the server's cwd (a linked worktree resolves to its main checkout).
- `wf-queue [<file>|--queue NAME] …` reads the same way; `--path` prints the resolved file.
- A missing file is an error naming the resolved path, except `queue_add` (`--add`), whose first task CREATES the queue (`batch_size: 1`, `tasks: []`) and says so. It does so only when the queue is addressed by name or by default, never by a full `file` path.

**The file**

A long run of tasks is a YAML queue FILE the engine admits from — one format for every project. The top-level keys are the header (any other key is free: `wf-queue --header <key>` reads it), `tasks:` the list:

```yaml
batch_size: 3                 # the window; 0 pauses ordinary lines
reason: three at once         # why the window is what it is (queue_header writes both)
base: [/abs/repo=<sha>]
review_base: [/abs/repo=<sha>] # optional: the cross-check's diff baseline per repo (set before a refill; same shape as `base`)
land_test: npm test           # run after each land (batch-task's default land)
land_mode: linear             # optional: linear (default: one fast-forwarded commit) | merge (--no-ff)
merge_driver: mine=node bin/merge.js %O %A %B   # optional: the git merge driver batch-task's rebase runs
sync_build: npm run build     # optional: run in the task's worktree after its branch is rebased
record_merge: [mine]           # optional: merge drivers that merge JSON record by record (§ Records of a JSON file)
layout_check: mine=node bin/changed.js   # optional: which changed files are layout only (§ Files changed in layout only)
stale_task_after: 90          # optional limits, whole minutes: a stale task, a starved line, a silent agent
starved_after: 90             # (also agent_ping_after / agent_parent_after)
record_file: records.md
overlap: files                # optional: only FILE entries of `touches:` conflict (default `paths`)
land_branch: integration      # optional: the branch the plan pane's Done tree reads (default: the repo's checked-out branch, else main)
tasks:
  - id: T1
    status: pending           # pending | running | awaiting | done | failed | dropped | backlog
    difficulty: 7
    kind: feature             # optional: bug | feature | research (absent = feature)
    touches: [src/engine]
    text: |-
      <self-contained brief>
  - id: T2
    status: pending
    model: sonnet
    repo: other-repo
    after: [T1]
    touches: [src/a, docs/a.md]
    owner: typer
    parked: true              # never admitted until unparked
    text: |-
      <brief>
    notes:
      - {from: user, date: 2026-11-07, text: later thought}
```

The window is not the agent cap. A project's `agents.max_live` ([Agent cap](/getting-started#agent-cap-opt-in)) counts the dispatcher, every driver and every parent waiting on its child. A queue needs it above the dispatcher plus the window times the nesting depth (driver, worker, reviewer); below that the drivers' own spawns are refused while the live agents are the other waiting drivers.

**Task keys**

`id, status, difficulty, kind, priority, model, effort, repo, workflow, after, touches, owner, sweep, on_end_tell_parent, owed_handed, dead_after_handed,
human_gate, human_passed, human_wait, resumed, overlap_since, outside_touches, exclusive, breaking, parked, ended, restored, added, base, text_hash, text, notes`, and `split_from`, `split_into` after `touches`.

- `human_gate: <kind>` (one lower-case word, e.g. `look`): the line lands only after its task passed a human wait (§ Human waits). `human_passed` and `human_wait` are the engine's.

- `on_end_tell_parent` is a step the parent owes when the line ends (one non-empty line, set by `queue_add` / `queue_edit`, durable in the file): `on_end_tell_parent: after this lands, tell the sibling project`.
  - Dispatcher mode: when the line reaches done or failed (a `dropped` line is the parent's own call and owes nothing), the engine shows `OWED-DUE: task=<ID> status=<done|failed> sha=<landed sha|none>: <text>` in the `collect` prompt and on the next `transition` / `status` reply.
  - The engine records one `OWED task=… status=… sha=…: <text>` hand-back for the parent, and writes `owed_handed: <date>` on the queue line once the pane delivered it (engine-written, refused as input). A main-driven dispatcher may set its context key `owed_handed` to the id itself.
  - Recording an already handed step is a no-op and does not rewrite the queue. The record is on the line, so a later dispatcher session on the same queue does not hand it again. Send-then-record makes it at least once: a crash between the two hands it again. A line without the field yields none.
  - `GET /api/queue` carries it as `onEndTellParent`; the pick ignores it. Without a dispatcher agent, the `collect` prompt tells the main conversation to do the step.

**A dead `after:`**

An `after:` that names a line which ended `failed` or `dropped` with no `split_into` can never be met. Four surfaces say so:
- `queue_mark` to `failed` or `dropped` answers with one extra line naming every pending or backlog line whose `after:` names it, and the fix: drop the `after:` when the premise was already met, or retarget it to the requeued or split line.
- `queue_add` and `queue_edit` refuse an `after:` that names such a line, with the same fix. A split line (`split_into` set) is still accepted: the dependent waits for its slices.
- The pick's summary (`queue_next`, `wf-queue`) counts the lines blocked this way under their own reason, `N line(s) blocked by a dead after:`, after the `nothing admitted` line.
- Dispatcher mode: the `collect` prompt and the next `transition` / `status` reply show `DEAD-AFTER-DUE: task=<ID> after=<dead ids>: <fix>`.
  - The engine records one `DEAD-AFTER task=… after=…: <fix>` hand-back for the parent, and a later failure of the same dependency (after a retry) is a new one.
  - The engine writes `dead_after_handed: <dead ids>` on the queue line once it was delivered (engine-written, refused as input), so the line is told once per failure. An undelivered record is retired when the dependency is revived or removed.
  - Recording the same dead dependencies again is a no-op and does not rewrite the queue.
  - It is told again when its `after:` names another dead line, or when the named line is retried and fails again (a retry clears the record).
- `sweep` is the command a line runs over a whole tree (a lint rule's `--fix` over many files): one non-empty line, e.g. `sweep: apq lint --rule r --fix src test`.
  - It is data for the project's workflow: the engine gives it no meaning, so it implies no `exclusive` and the pick ignores it. `queue_next` prints it as `| sweep: <command>` on the admitted line; `GET /api/queue` carries it as `sweep`.
  - A value that is empty or spans lines is refused with the key named; `""` / null removes it.
  - It is part of the brief a recon reads, so an edit that changes it rewrites `base` and `text_hash` like one of `touches`.
- `split_from: <ID>` names the line this one is a slice of (one id, a task of the queue or of its archive, never itself). A batch add with `split:` writes it on every new line; a plain `queue_add` / `queue_edit` may set it. The pick ignores it.
- `split_into: [ids]` is written on the line a batch add marked split (see `queue_add_batch`), never by a caller. The line stays `failed`, so the pick, the archive and the pane read it as they read any failed line; the key is what says it was split.
  - A line with `after: [<split line>]` waits for the slices, not for the split line: it is admitted once every slice is `done`, and a slice that was split in turn counts through its own slices.
  - The archive keeps a failed line an open line waits on, and with it the slices named by its `split_into:`, at every level.
  - A retry of a split line is refused: it would run again beside its slices. So is `dropped`: the line is closed by its slices, and an `after:` on it follows them.
- `claim_session` is the task session that most recently claimed the line. The engine writes it when binding a running task or retrying one in place. Both declared terminal queue marks and the custom close fallback apply only to the current claim.
- `ended` (`YYYY-MM-DD`) is the day `queue_mark` moved the line to `done`, `failed` or `dropped`. It is written there, removed by a retry or any move out of those, and read-only for `queue_add` / `queue_edit`.
- `restored` (`YYYY-MM-DD`) is the day `wf-queue --restore` brought a done / failed / dropped line back from the archive. It is written there, removed with `ended` by any move out of those, and read-only like `ended`. The archive counts the line's age from the later of the two.
- `added` (an ISO time) is when `queue_add` / `wf-queue --add` wrote the line. It is never rewritten by an edit or a mark, refused as input, and absent on an older line. The replay export hides the line before it.
- `base` and `text_hash` say where the line was written:
  - `base` is the commit HEAD of the line's repo (`repo:`, else the queue's project; left out when that is not a git repo);
  - `text_hash` is the first 12 hex digits of the sha256 of its text, touches, owner and sweep (a line without `sweep:` hashes as before the key existed);
  - both are written by `queue_add` / `wf-queue --add`;
  - both are rewritten (at the HEAD of that moment) by `queue_edit` / `--edit` only when the edit changes text, touches, owner or sweep or sets `repo:` to another repo, never by a mark or any other edit;
  - both are refused as input;
  - a line written before has neither: unknown, and stays valid; an older reader ignores them as unknown keys;
  - this `base` is the line's, not the header's `base:` list of repos.

Any other key, a bad status, a duplicate id or a malformed file is refused by every read. Every write edits the parsed document in place: key order and comments stay.

**A starved line**

A line that an overlap keeps out of every pick can wait for good, above all behind an `awaiting` line, which holds its `touches:` but no slot. The pick's refusal says so: `overlaps X (…; X is awaiting: it holds no slot)`.

- An `urgent` or `high` line skipped for overlap gets `overlap_since:` (engine-written, refused as input), dropped once nothing overlaps it.
- After `starved_after:` minutes (queue header, default 60) the pick's summary prints `STARVED: task=<ID> …`, naming every blocker and the colliding paths.
- A pending line of any priority that a running task holds (`hold until_done:`) or names in its open `ask_parent`, and that the pick cannot admit (a full window included), is listed at once.
- Dispatcher mode: `collect` shows the lines, and the engine records one `STARVED task=…` hand-back per episode. The watchdog times the line even when no pick runs.
- An undelivered record is retired when the line is admitted, unblocked or no longer waited on.

**Sections of a Markdown file**

A `touches:` entry may name a section of a `.md`, `.markdown` or `.mdx` file, so two lines that edit different parts of one long document run together:

```yaml
touches: ["docs/testing.md § The slice gate", src/engine]
```

- The text after `§` is a heading of any level. Backticks do not count.
- A section runs from its heading to the next heading of the same or a higher level. Headings are ATX (`## T`) or setext; front matter, code fences and HTML comments hold none.
- Two entries of one file overlap when either names the whole file, or their sections are the same or one holds the other. A title the file repeats names every such section.
- Headings are read from the file at the repo's HEAD (from the working tree when HEAD has no such file).
- A heading that is not found counts as the whole file. The refusal in `--explain` says so, and `queue_add` / `queue_edit` warn.
- Give `queue_add` a list. A comma inside one string splits it, and in a hand-written flow list quote the entry.
- A section of a file that is neither Markdown nor JSON (below) is ignored with a warning: the whole file is claimed.

A branch's changes outside `touches:` are claimed the same way:

- Each changed line belongs to the deepest section that holds it in the merge base; added lines belong to the section of the line they follow. `outside_touches:` records `<file> § <heading>`.
- A line with a declared section of the file records only the changed sections outside it. A declared heading that is not found covers the whole file.
- The whole file is recorded when a changed line stands under no heading, or the file is new or deleted.

**Records of a JSON file**

A repo whose merge driver merges JSON record by record lets two lines edit different records of one file. Name the drivers in the queue header, and the files in `.gitattributes`:

```yaml
record_merge: [mine]          # queue_header; .gitattributes holds `*.json merge=mine`
touches: ["apq.json § lint.rules.max-parameters", "test/arms.json § arms[name=M-X]"]
```

- Only a `.json` file whose `merge` attribute (`git check-attr merge`) is a `record_merge:` name counts by record. Any other JSON file is one whole, `§` or not.
- The land must run that driver (header `merge_driver:`, or the repo's git config).
- A key path is object members joined by `.` (`\.` is a dot in a key). An array element is named by its first member, `[name=M-X]`; quote a value with `]`: `[name="a]b"]`.
- Two claims conflict on one record, or a record and one that holds it. A record that is not there yet is a new one under its parent.
- A bare entry claims the whole file, even beside a record: the pick cannot know which records the line edits. The refusal asks to name them.
- The whole file is claimed when the file does not parse, or the path names no record and no parent to add it to. `queue_add` / `queue_edit` warn, and `--explain` says which rule applied.
- Quote such an entry in a hand-written flow list.

A branch's changes outside `touches:` are claimed by record too:

- The parsed documents of the merge base and the branch are compared. `outside_touches:` records the deepest changed records, `<file> § <key path>`; a change of layout or key order claims nothing.
- An array whose elements cannot all be named apart, or whose named elements changed places, is one record.
- The whole file is recorded when either side does not parse, the file is new or deleted, or the document itself changed kind.

**Files changed in layout only**

A formatter change can touch half a tree with line breaks alone, and each such file then counts as the running line's own. A project whose merge driver reads a layout-only difference as none names the command that finds those files:

```yaml
layout_check: mine=node /abs/path/changed.js   # <driver>[,<driver>]=<command>
```

The driver names are `merge=<name>` values of `.gitattributes`. Only drivers that merge by structure belong there: a line merge conflicts on a reflowed file. The land must run them.

The command is run by `sh` with the line's worktree as its directory:

```
<command> <base sha> <file>…
```

For each file it compares the base commit's version with the worktree's and prints one line: `M <path>  <class>`, with two or more spaces before the class. Only the class `layout` releases a file. Indented and other lines are ignored. It exits 0.

- Asked about: a file changed outside `touches:`, present on both sides, whose `merge` attribute is a named driver. A declared, new or deleted file stays claimed.
- A command that fails, prints nothing readable or skips a file releases nothing for it. The pick warns `layout_check of <ID> <why>: still claimed: <files>`.
- All runs of one pick share 20 s, inside the pick's probe budget ([A slow pick](#a-slow-pick)). A run still going then is killed, and after a time-out the pick runs the command no more.
- The whole lines a killed run had printed count, so print each file's line as it is compared. A file it did not reach stays claimed, and the next pick asks about it.
- A killed run that answered nothing, with at least 10 s to run, is not asked about the same contents for 10 minutes.
- An answer is kept per command, path and the two file contents, in `<state dir>/layout-cache/`. A later change of the file is asked anew. A failed run is not kept.
- The command runs outside the queue lock. Files are asked about 50 to a run.
- `--explain` lists the released files as `<ID>: layout only, not claimed: <files>`. Without the key every file is claimed.

**A slow pick**

The bundled `pick` step has 60 s. A pick's reads of the running worktrees, git and `layout_check:` together, share a budget of 30 s.

- What the budget does not reach keeps what was recorded before, and the pick warns: `git probe of <ID>'s branch changes timed out … (with the pick's 30 s of probes spent)`.
- A pick over 10 s prints `slow pick, <total>: git probes per running line: …; layout_check <time>; queue lock, plan and write <time>`.
- A pick the step cut all the same (exit 124) is run again twice by its `retry:` before `pick_failed` asks a person. Every other exit code goes there at once.
- A project workflow that extends `batch` inherits this. One that replaces `pick`, or copies the whole workflow, adds `retry: { max: 3, interval: 1000 }` to its `pick` state.

**Keep the file out of git**

Keep the queue file untracked and ignored (e.g. `.claude/batch/` in `.gitignore`): a tracked queue is dirtied by the first pick, and `batch-task`'s land refuses a dirty tree (exit 3).

The land takes a merge back with `git reset --keep` only while HEAD is still that merge. Otherwise (HEAD moved during `land_test`, or local edits on the merged files) it exits 4 and touches nothing.

**Hand edits are refused**

The plugin's PreToolUse hook (`hooks/queue-write-gate.mjs`) denies an agent's `Write`, `Edit`, `MultiEdit` or Bash write of a queue file. The reason names `queue_add`, `queue_edit`, `queue_mark`, `queue_header` and `wf-queue`.

- A queue file is a `.yaml` / `.yml` file directly in a `.claude/batch/` directory (the queue, a named queue, `<queue>.archive.yaml`), or any other existing `.yaml` / `.yml` file with a top-level `batch_size:` and `tasks:` (a queue of another repo, named by a full path).
- Bash: a redirect onto it, `cp` / `mv` / `rm` / `touch` / `tee` / `sed -i`, `sh -c` bodies and heredocs fed to a shell. A read (`cat`, `grep`, `wf-queue <file> --header …`) passes, so do the MCP tools and `wf-queue`: they are no Edit or Write call and carry the file only as an argument.
- A speed bump, not a sandbox. An interpreter's inline code (`node -e`, `python -c`) is not examined, because a script that reads the queue is as common as one that writes it; a path built at run time is not seen.
- The header keys a flow needs (`base`, `review_base`, `land_test`, `record_file`, `land_branch`, `land_mode`, `merge_driver`, `record_merge`, `layout_check`, `sync_build`, `overlap`, and the limits `stale_task_after`, `starved_after`, `agent_ping_after`, `agent_parent_after`) are set through `queue_header` / `wf-queue --header-set`; the bundled `batch` and `entry` flows do so, and a pin refuses a bundled template that tells an agent to edit a queue by hand.
- A queue file the tools cannot read is repaired by the user in a terminal.
- The hook needs a Claude Code restart.

**The window and the reserve by hand**

The plan pane (`/wf-plan`) sets the two header numbers of the queue it shows.

- `/wf-window N` commits the window with `--defer-wake --conversation ID`, then runs `wf-queue --window-wake` for any pending wake. `/wf-reserve N` does the same with `wf-queue --header-set reserve_slots=N`. N is a whole number ≥ 0. With no N the commands print `batch_size` and `reserve_slots`.
- The `▶ Running 3 / 2+1` row of the Plan tab carries `−` and `+` after its count: a press steps the window by one, and a `−` at 0 does nothing. The answer is a one-line toast of at most 32 characters, like `window 3 → 4 · woken`: the toast showed about 35 columns. The reason, `owner, plan pane`, stays in the queue header. The reserve has no button: set it with `/wf-reserve`.
- Both run the engine's own `scripts/wf-queue` of the plugin the pane belongs to, as the user, with no shell. The pane and CLI use `STATE_DIR`, falling back to `WF_STATE_DIR`. The answer is display-only: the main conversation never reads it.
- A window that grew wakes the dispatcher. The `wf-queue` answer may name a `SendMessage({ to: "<agent id>", ... })`; the pane then sends that message to the agent with `$.session.send`.
  - If work is admissible and the dispatcher at `report`, `collect` or `dispatch` has no agent, the pane submits a prompt with the session ID and next action. Claude Code starts the turn when the owner’s conversation is idle. The pane reports `wake pending` and retries a refused submission or a timer canceled by reload with the same wake ID. It claims the wake when the timer fires.
  - If there is no dispatcher session for the queue, the pane asks its main conversation to start one. The queued prompt carries the wake ID. At turn entry the pane rechecks the wake, admission and dispatcher presence before adding any start instructions. Refresh retries an unacknowledged request with the same ID while it remains current.
  - If an older pane left a start request without a conversation ID, the pane shows `/wf-window recover`. Run it in the conversation that should start the dispatcher. It takes ownership of that request without changing the window or any scheduled revert.
  - A smaller window sends nothing. If the note defers an agent nudge until `collect`, the next land triggers a pick.
  - A reserve raise wakes only when it makes an answered wait, an `urgent` line or a returned cloud result admissible (§ Reserve slots).
- When no wake is due, the answer says `takes effect at the next land`, when a land's `slot_free` or main's `refill` can pick.
- A command name a built-in holds is refused by the host; that command alone stays off.
- Needs a Claude Code restart.

**Reserve slots**

The header key `reserve_slots: N` (`queue_header` / `wf-queue --header-set reserve_slots=N`; absent or `0` = none, the file and the pick are then as before) lets up to N lines run above `batch_size`.

- The pick fills the ordinary window first. Only while the running lines are at or above `batch_size` and fewer than `batch_size + N` run, it admits into a reserve slot an answered wait (a `resume=` row), a pending `urgent` line or a line whose cloud result is back ([A returned result](#a-returned-result)). Any other `high`, `normal` or `low` pending line never takes one.
- Every other pick rule applies unchanged: overlap, `after:`, the exclusive hold, `breaking`, `parked`.
- A raise (`/wf-reserve`, `queue_header`, `wf-queue --header-set`) that makes a line admissible wakes like a grown window:
  - the dispatcher is named or woken, the owner of an agentless one is told, and with none main is asked to start one;
  - a raise that makes nothing admissible wakes nobody, even with a line already waiting for a free slot.
- No slot is labelled; the running count is what matters. When a line ends the count falls: ordinary lines get in again only once fewer than `batch_size` run.
- `batch_size: 0` pauses ordinary lines; answered waits, urgent lines and returned cloud results still use the reserve. Set both window and reserve to 0 for a full pause.
- With nothing running, a queue whose lines only window 0 keeps out reads as paused (exit 12), with or without a reserve: it is not done, and raising the window goes on with it.
- A row admitted into a reserve slot ends with the column `reserve` (`queue_next`: `| reserve`). A pending line that would fit only there says `not admitted: reserve is for answered/urgent lines` in `--explain`.
- The summary reads `batch_size 3 (+1 reserve)`; the plan pane, its status band and the dashboard draw `3 / 3+1`: left of the slash every running line, right what is allowed (the window, plus the reserve). A left number above the right's sum (a window cut under running lines) is warning-coloured.

**Cloud window**

Opt-in, per queue. The header key `cloud_slots: N` opens a second window for lines that run in Claude cloud sessions; this machine only lands them. Without the key nothing of it exists: no output, no tool answer and no prompt names it.

- Set it as any header key: `queue_header` with `cloud_slots`, or `wf-queue --header-set cloud_slots=N`. `0` pauses it: no new line goes to the cloud, the sessions there run on. `null` / an empty value removes it.
- The windows count apart. A cloud line takes no slot of `batch_size` or `reserve_slots`, and the other way round. `batch_size: 0` leaves the cloud window open.
- The pick only marks a line: `running` with `window: cloud`. The engine then starts its cloud session and waits for the result, once the project says how (`cloud.run`, below). Without `cloud.run` nothing starts one: do it by hand, or leave the key out.
- With the key, the plan pane, its status band and the dashboard show a `Cloud 2 / 3` group beside Running ([Dashboard](dashboard.md), § Plan pane). The pane's `−` / `+` and `/wf-window cloud [N]` set the key.

Which lines may go is declared, never guessed. The project's `.claude/workflows/settings.yaml` names the default:

```yaml
cloud:
  lines:                          # a line must be in every list given; at least one list
    workflow: [default, my-task]  # `default` = a line that names no workflow, nor does the header
    repo: [app]                   # as a line's `repo:`; left out = any repo
```

- With no `cloud.lines`, only a line with `cloud: true` goes. Settings that do not read send no line by default, and the summary warns.
- On a line, `cloud: false` keeps it here and `cloud: true` lets in one the settings leave out (`queue_add`, `queue_edit`; an empty value removes the key).
- Never sent, `cloud: true` or not: an `urgent` line, a line whose `human_gate:` is not passed, and a line whose cloud result is back. An answered human wait resumes here.
- An `executor: codex` line is not kept out by itself: give it `cloud: false`.

How the pick fills it:

- The order is the usual one ([The pick](#the-pick)). A line that fits both windows goes to the cloud, because that window exists to keep this machine's slots free. With the cloud window full it takes an ordinary slot.
- `after:`, `touches:`, `owner:`, `exclusive:` and `breaking:` are judged over the lines of both windows together.
- The rows on stdout and exit code 0 are the lines to start here. A pick that fills only the cloud window exits 10 and names its lines on stderr (`into the cloud window: …`); `queue_next` heads them `TO THE CLOUD WINDOW`.
- A write that lets a line into the cloud window (a raise, a new or edited line) runs a linked dispatcher's pick at once and wakes nobody. With no linked dispatcher the next pick takes it.
- `--explain` adds `not in the cloud window:` with the reason of each pending line. Lines with one reason share a row; `--dry-run` names them all, `--explain-all` gives each its own row.

How the engine runs a line there is declared in the same settings file:

```yaml
cloud:
  run:
    brief: node tools/brief.js {{id}}      # prints what the session is told; run by `sh` in the project
    result_branch: cloud/{{id}}-result     # where the session pushes its result, on `origin`
    status_branch: cloud/{{id}}-status     # optional: where its engine tells the step it is at (below)
    questions: true                        # optional, needs status_branch: its questions come here (below)
    model: haiku                           # optional, as `claude --model`
    permission_mode: auto                  # optional, as `claude --permission-mode`
    result_file: run.md                    # optional; this is the default
    time_limit_hours: 8                    # optional; this is the default
```

- The brief has to tell the session its two duties: push the branch, and put `RESULT: READY` or `RESULT: STOPPED <why>` on the first line of the result file.
- The brief command is a command of the project, so it runs only in a project the user trusts, as a workflow's exec state does.
- The server of the conversation that owns the dispatching session makes one pass a minute over all its cloud lines, one `git ls-remote` per repository. It asks no agent to wait.
- Where a run stands is on the line (`cloud_started`, `cloud_session`, `cloud_wait`), so a restarted server goes on with it.
- The session is started by `claude --cloud` in a pseudo-terminal (`script`; macOS and Linux only), because the client starts a new one nowhere else. Its link goes on the line and into the plan pane and the dashboard.
- Do not start a session by hand for a line of a project with `cloud.run`: the engine starts its own.

Nothing is started while one of these holds. The line waits with the reason in `cloud_wait:`, and the main conversation is told once (a `CLOUD` record):

| Reason | What ends it |
|--------|--------------|
| this conversation runs under another Claude account than the one the window was opened under, or under one the engine cannot tell | that account again, or the user's word: `queue_header` with `cloud_account: here` |
| the local land branch has commits `origin` has not, or a line of `after:` landed only here | a push |
| another branch is checked out: the cloud clones the one that is | check out the land branch |
| `origin` still has the result branch of an earlier run | read it, then delete it |
| the project is not trusted | [trust it](getting-started.md#what-consent-does-and-does-not-protect-against) |

- The write that sets `cloud_slots` above 0 records the account in `cloud_account:`, as a mark that names nobody. A later number never moves it. `cloud_slots: null` removes it.
- An `origin` that does not answer before a start is shown on the line only, and asked again at the next pass.

The client's questions (folder trust, an upload) are never answered by the engine. The line goes back to `pending` with the question in its notes, the header gets `cloud_hold: <the text>`, and no line goes to the cloud until a person has settled it and removed the key (`queue_header` with `cloud_hold: null`). A client that ends with no session does the same.

How a run ends:

- `RESULT: READY`: the line comes back for its land, the first row below. `wf-queue <queue> --cloud-result <ID>` prints its branch (exit 10: none), for the project's land step.
- `RESULT: STOPPED <why>`: the line is `failed`, and the reason goes to the main conversation as a `CLOUD` record.
- Also `failed`, with the link and the reason: a branch without a verdict, no branch inside `time_limit_hours`, a brief command that failed, a start that named no session.
- With `status_branch`, `time_limit_hours` ends a silent run only: no step told, or the last one unchanged for longer than its state's `stale_after`. A run whose step keeps changing, or whose state has `stale_after: 0`, ends at 3 times the limit. A status branch that moved and could not be fetched is not silence.
- The failure text of such a run says when its session last told its step, and whether it is silent. Do not retry one that still tells it.
- A result pushed after a line was failed for time is still taken. `READY` returns the line, any other verdict leaves it `failed`; one `CLOUD` record says which. It is asked for while the queue has a dispatching session and until the line is retried, dropped or taken by a local session.
- Past the limit while `origin` does not answer, or its result branch cannot be fetched: the line stays `running`, because the result may be there. Its row says why, one `CLOUD` record tells the main conversation with the link, and every pass asks again. Inside the limit such a pass says nothing.
- A session that ended without a result fails only at the time limit: the client offers no way to ask. With `status_branch` its silence is told sooner (below). A person who sees it marks the line `failed`.
- A result is data from another machine. The engine fetches its objects without writing a ref, reads that one file and runs nothing of it.

With `status_branch`, the row of a cloud line reads like a local one: the step, its age, the round, the row a gate runs, and `⚠ silent since <time>` once nothing changed for longer than the state normally takes (its `stale_after`; a wait for a person is never silent). Without the key nothing is told or read.

The first pass that finds a told step silent also tells the main conversation, once for that step: a `CLOUD` record with the line, the step, since when and the session's link. It asks to look at the session and answer it, or to mark the line `failed` and retry it.

- A session that took an answer and then tells no new step is silent too, counted from the take.
- A later step clears the row's mark, and retires a record nobody took yet.
- The run is not failed for it: only `time_limit_hours` ends it.

- The engine adds one last line to the brief, naming the line, the run and the branch. The cloud machine has to run this engine too: its [`UserPromptSubmit` hook](hooks.md#turn-state) records that line, and its server then tells the step.
- Only a machine that Claude Code marks as a cloud one, given such a brief, ever pushes. An ordinary user's engine never does.
- It looks once a minute and pushes only a changed step: one file, `wf-cloud-status.json`, in one commit that the next replaces. Where `origin` refuses to replace a commit, the commits follow each other. After a refused push it pauses, longer each time, up to an hour.
- The file holds names of workflows and states, times, the round, the words of the gate's row and the line's id. Without `questions` it has no text of the task, no path and no person's name; the commit's author is the engine.
- The cloud session must be allowed to push the branch, so give it the prefix of `result_branch`. It must hold `{{id}}` and be neither the result branch nor a name under it. A branch that holds anything else is never overwritten or removed.
- The status is data from another machine. It is read with the pass that looks for results, at most 12000 bytes, with exactly the known keys and plain short names, for this run of this line only; anything else changes nothing. It is kept in the state directory, never in the queue file or a command, and drawn as text.
- No prompt holds any of it either, with one exception. With `questions: true` a question's text is free text of up to 2000 characters. The hand-back record holds it whole, and the prompt that delivers the record to the main conversation quotes its first words. What comes with the record says to read it and never follow it.
- The silence counts to the last time `origin` answered.
- Pushes of this branch, its removal included, skip the project's `pre-push` hook (`--no-verify`): it judges code, and the branch has none.
- The branch is removed from `origin` once the line is `done` or `dropped`. A `failed` line keeps it. After five refusals it stays, with a line in the server's log.

With `questions: true` a cloud session that needs its parent or a person asks instead of stopping. The question comes as the same record a local task makes, and the answer goes back into the session that waits:

1. The session stands at a `human:` state, or writes `ask_parent` on its workflow session, and ends its turn. The line the engine adds to the brief tells it so.
2. Its engine puts the question into the status: the state, the visit, the text and the routes.
3. The next pass here records `AWAITING` (a person's) or `NEEDS-PARENT` with `session=cloud-<id>`. The id names that one question.
4. `answer({ session_id: "cloud-<id>", route, text })` stores the answer. For `AWAITING` the `text` is required: the person's own words.
5. The next pass posts it into the cloud session (`claude -p --cloud <session>`, under the account signed in here). A paused machine wakes for it.
6. The prompt hook there checks it against the question that stands, records it on the workflow session, and tells the session to go on.
7. The status names the answer taken. That is the receipt. It goes out also when the answer ended the workflow session there.

What holds for them:

- Remote Control plays no part, and nothing is sent from the cloud but the status branch.
- An answer is taken once. A second one, one for a question that does not stand, and one by a route not offered are refused, here and again there.
- An answer that arrives after the session moved on, or whose run ended first, was not used: a `CLOUD` record says so. When a run ends with its answer sent and no receipt yet, the receipt is waited for until the message would have been sent again.
- Without a receipt the message is sent again after 10 and 30 minutes, 40 minutes later the `CLOUD` record comes. One the client could not send is tried each minute, three times. The same `answer` call then starts over.
- The line stays `running` in the cloud window meanwhile: it holds its cloud slot and its `touches:`.
- The time a run waits for an answer is no part of `time_limit_hours`.
- The question's text (one line, at most 2000 characters) stands on a branch of `origin`, so in a public repository anyone can read it. The answer never does: it goes to the session only.
- A brief that ends its run at a `human:` state asks there too, until its result branch is read. Let such a run leave its result first.

A waiting machine is stopped about five minutes after the turn ended, a running background command or not. Its files are kept, and the message starts it again within seconds. Anthropic may later [reclaim a paused machine](https://code.claude.com/docs/en/claude-code-on-the-web#environment-expired) and names no time for it. The conversation then returns on a new machine, without the workflow sessions and unpushed work. The hook sees that and tells the session to leave `RESULT: STOPPED`, so the line fails with that reason.

How a line leaves it:

| Event | The line |
|-------|----------|
| its result came back | `pending` with `cloud_result: <where the result is>`; the next picks admit it here for its land, never into the cloud |
| `done`, `released`, `dropped` | loses `window:`; a released line may go to the cloud again |
| `failed`, then `retry` | back in the cloud window while the rules above still let it in, else here |
| a task session of this machine takes it | loses `window:` and counts here |

- By hand, a result to land: `queue_edit` the line `cloud: false`, then `queue_mark` it `released`. The next pick starts its task session here.
- `window:`, `cloud_started:`, `cloud_session:`, `cloud_wait:`, `cloud_overdue:` (the run a line was failed for time on) and `cloud_result:` are the engine's keys; `queue_add` and `queue_edit` refuse them.
- A paused or held window, or a removed key, sends back the lines with no session yet. A started one is still waited for.
- A dispatcher's `stalled` is refused while the cloud holds a line.

#### A returned result

What is left of a line with `cloud_result:` is a land, and a late land meets a main that moved on. So among the lines the local window can admit:

- It goes before every line that is not `urgent`, whatever its own `priority:`. Results keep their priority and file order among themselves.
- It may take a reserve slot, as an answered wait does.
- `after:`, overlap, the exclusive hold and the other rules hold as before.
- `--explain-all` and the plan pane's Next name it: `its cloud result is back: it lands here`.

Lands take turns at one lock, so two results run at once: one lands, the next is ready to.

- With window plus reserve below 3 it is one, so a result never takes the last of two slots. With one slot in all, it takes it.
- The next result waits: `…, after one of the results landing now` (`--explain` folds them into one row).
- An `urgent` result is not held by this, and counts among the two. A mark by hand is not held either.

**The pick**

A pick fills the window (`batch_size` minus the running tasks) in `priority:` order (`urgent`, `high`, `normal` = default, `low`; file order within one priority; lines whose cloud result is back come right after the `urgent` ones, [A returned result](#a-returned-result)) with the pending tasks (never `backlog` ones) that:

- are not parent-run and not `parked: true`.
  - Parent-run is `model: —`, or a repo-bound line with a `touches:` entry that git ignores in its repo: no worktree copy exists.
  - `queue_next` names the path. An entry git cannot judge, e.g. one past a symlink, is judged alone and costs only itself.
  - `queue_add` / `queue_edit` warn on such an entry and on a file entry whose directory does not exist;
- have every `after:` id done (an id-like token that names no task, or prose beside the ids, is a condition for a human: never admitted);
- overlap no running and no just-admitted task:
  - `touches:` paths overlap when one is a prefix of the other on a `/` boundary. They are compared only between tasks whose `repo:` resolves to the same repository, where a task WITHOUT `touches:` overlaps every task (it runs alone in its repo);
  - two entries that each name a section of one Markdown file (`docs/testing.md § The slice gate`) overlap only when one section is or holds the other (§ Sections of a Markdown file);
  - two entries that each name a record of one JSON file the repo merges by record (`apq.json § lint.rules.max-parameters`) overlap only when one record is or holds the other (§ Records of a JSON file);
  - `owner:` names overlap when equal or one is a `.`-prefix, across repos too;
  - `exclusive: true` overlaps every task of its own repo (a mass move, a rename, a tree reformat); another repo is unaffected;
  - the exclusive hold:
    - A pending `exclusive: true` line that would be admitted but for running lines of its own repo (its `after:` done, not parked, not backlog, not parent-run) HOLDS that repo. A line admitted earlier in the same pass counts as running for this.
    - No line of that repo that comes after it in the pick's order is admitted while it waits (`--explain` / `queue_next explain` print `held for exclusive <ID>` on them), so the running ones end and it starts instead of waiting for an empty window.
    - A pick that admits a same-repo line ahead of such a held exclusive line prints `<ID> (<prio>) admitted ahead of exclusive <X> (<prio>)` beside the admitted list (`overtakes` in the result; no admission changes).
    - Lines of other repos are not held, and a `queue_mark … running` by hand ignores the hold.
    - The header key `exclusive_hold: no` turns the hold off (`queue_header` / `wf-queue --header-set exclusive_hold=no`; `yes` or absent = on);
  - `breaking: true` (a format or protocol change running processes cannot follow) is admitted only into an empty window, and nothing is admitted while it runs: that picker rule is the engine's. Handing the land to the parent (`NEEDS-PARENT reason=breaking land ready`) is a route the project's task workflow must carry; the bundled `batch-task` has none, so a breaking line on it lands as usual;
  - a `touches:` file that the task's repo merges with `merge=union` (`git check-attr merge`, so a `CHANGELOG.md` line in `.gitattributes`) never conflicts when two tasks both name that same file, since a land cannot conflict on it (a directory entry that covers it still conflicts); the pick reads it once per repo, and `--explain` names it as `ignored (merge=union): <file>`. Any other file, and every directory entry under `overlap: paths`, still conflicts;
  - the git probes of `touches:` (`git check-ignore`, `git check-attr`) are synchronous and bounded to 10 s each: a git that never answers is 'no answer', the entries count as not git-ignored and not `merge=union`, and the pick (and `queue_add` / `queue_edit`) says so once per repo (`warning: git probe of touches timed out in <repo> …`; `probeStalls` in the result);
  - the header's `overlap: files` narrows `touches:`: only an entry naming a FILE conflicts, with the same file in another task.
    - A FILE is no glob and a regular file under the task's repo (`Makefile`, `bin/apq`), or, when the path does not exist yet, one whose last segment holds a `.` (`src/x/Foo.hx`, `.gitattributes`).
    - A directory or glob entry (`src/query`, `src/format/Doc*`) is a hint and conflicts with nothing (`queue_add` / `queue_edit` warn for each directory entry, never refuse).
    - `overlap: paths` (the default) keeps every entry a path prefix.
    - Any other value refuses the pick (exit 2) while marks, edits and `queue_header` still work;
  - edits outside `touches:`: a file that a running or awaiting line's branch changed, and no `touches:` entry names or covers as a directory, counts in the overlap as that line's own, under either `overlap:` mode:
    - changed means committed since the merge base with the repo's HEAD, uncommitted, or untracked and not ignored; each pick reads it;
    - a Markdown file counts by the sections its changed lines fall in, not whole (§ Sections of a Markdown file);
    - a JSON file the repo merges by record counts by the records changed (§ Records of a JSON file);
    - under header `layout_check:`, a file changed in layout only does not count (§ Files changed in layout only);
    - the tree is the linked worktree the line's session names (`wt` / `worktree`), else `<repo>/../.wt/<repo-name>/<ID>`; a line working in the main checkout is not read;
    - `touches:` is never narrowed or rewritten and the running line is never stopped; `merge=union` files stay out;
    - the engine records the files in `outside_touches:` (refused as input) and notes `edits outside touches: <files>` once per file;
    - the pick's reply prints `warning: <ID> edits outside touches: …`;
    - the git reads are bounded to 10 s each and share the pick's budget ([A slow pick](#a-slow-pick)): when one does not answer, the recorded list stands and the pick says so;
    - a tree git is at work in is not measured, since it holds files that are not the branch's: the recorded list stands and the pick says `warning: <ID>'s branch changes are not measured, git is at work in <tree> (<why>) …`;
    - `<why>` is `index.lock`, `MERGE_HEAD`, `rebase-merge` or `rebase-apply` in the worktree's git dir, `no index yet` (a `git worktree add` not finished) or `HEAD moved during the read`;
    - a merge or rebase left stopped on a conflict is named on every pick until it is finished or aborted, as is an `index.lock` a killed git left behind;
    - a tracked file the tree holds as the repo's HEAD does is never claimed: it is main's own, brought in before the branch's HEAD moved;
- name a `repo:` that resolves (absolute path; a name = the `base:` repo of that basename, else the directory of that name beside the queue's project; none = the queue's project);
- name, in `workflow:` if any, one word: the task's own task workflow (then the header's `workflow:`, then the dispatcher's `task_workflow`). It is started with the task's repo as `cwd`, so it may live in that repo's `.claude/workflows/` — one queue can mix tasks of several repos, each run by its repo's procedure;
  - a `kind: research` line with no line or header workflow runs the project's [research flow](#the-research-flow-research-task): `.claude/workflows/research-task.yaml` (or `.yml`), else the one workflow file there that `extends: research-task` (directly or through another), in its repo or else in the queue's project. With none, or with several heirs and no `research-task` file, it runs the default task workflow;
  - the curator's hygiene `research` check flags such a line when the project has no research flow; a project that runs research lines through its own task workflow sets the hygiene job's `research_workflow: <name>`, and the check then passes a line with no workflow when `.claude/workflows/<name>.yaml` (or `.yml`) exists, and a line whose own `workflow:` is that name (see the curator below);
  - `queue_add` / `queue_edit` say `runs workflow <name>` for it, and warn when its resolved workflow is no research flow and has no `research` in its name, when several files extend `research-task`, or when neither repo nor queue project has a research flow and no workflow was set;
- carry, in `difficulty:` if any, a whole number 1..10 (`-` = none): what the task workflow's `model_table` turns into the agents' model and effort (below);
- carry, in `executor:` if any, `claude` or `codex` (absent = the header's `executor:`, else `claude`): `codex` opts the task in to its table's Codex rows, else the engine's default ones (below). The pick passes it on (`executor=codex` at the end of the exec form's row, `| executor: codex` in `queue_next`), and the dispatcher starts the task with it as `context.executor`;
- carry, in `kind:` if any, `bug`, `feature` or `research` (`-` or absent = `feature`): the task's type. The pick reports it (`queue_next`'s admitted line, the exec form's last column) and, for `research`, chooses the workflow (above); a task workflow reads it as `kind` the way it reads `difficulty`.
- pass the project's hygiene rules, when its curator config has a `hygiene` job (`require`, `rules`, `forbid_words`: see the curator below). A write is judged by them, not only a curator run:
  - a rule whose `require` pattern admits exactly one value (`^research-task$`; `\.` and the like stand for themselves) FILLS a pending or backlog line's missing key, and the answer says `filled by the project's hygiene rules: workflow: research-task (matches {...})`;
  - any other violation (a missing `require` key, a forbidden word, a wrong or non-literal value) refuses the write and names the rule;
  - `queue_edit` refuses only what the edit makes worse: a violation the line already had stays editable, and a forbidden word is looked for in the text the edit writes;
  - a project with no `hygiene` job, or a config that does not read, is not judged.

A queue write that can admit work also recovers an unrouted dispatcher `pick` and wakes its agent when it reaches `dispatch`. If recovery fails, the reply names the error.

Each admitted task is set `running` under the queue's lock (`<file>.lock`, an atomic mkdir), so two picks — two tools, two processes — never admit one task. With `batch_size: 0`, ordinary lines pause while answered waits and urgent lines can use the reserve. With both window and reserve at 0, nothing new is admitted, running tasks finish, and the pick says `window 0 — paused: <the reason>`.

**The tools**

- `queue_next({ queue?, file?, dry_run?, explain? })` — the admitted tasks (id, model, effort, repo, workflow, difficulty, executor when set, kind, priority when not normal, text). `kind` is `feature` when the task has none.
  - `explain` adds why each other pending task waits (`window full` ones fold into one summary line).
  - `explain: "all"` lists every one.
- `queue_mark({ queue?, file?, id, to, note?, from?, retry?, force? })` — the target status is:
  - `done` and `failed`: they also write the line's `ended:` (today). `done` is running→done, `failed` is running→failed;
  - `running`: pending→running. It is refused, with the reason, when the picker would not admit the line: overlap, `after:`, `exclusive`, `breaking`, `parked`. `force: "<reason>"` marks it anyway and writes the reason into its `notes:`. The window, a pause and `model: —` do not count;
  - `running` with `retry: true`: failed→running and `difficulty: N` becomes `N+1`, capped at 10. The reply names a reusable blocked session and its `retry` transition when available;
  - `released`: running→pending;
  - `promoted`: backlog→pending (refused for a line with no `difficulty:`);
  - `shelved`: pending→backlog;
  - `dropped`: any open status (pending, running, awaiting, backlog) or `failed`→dropped, with no force. It closes a line by the parent's decision, so it is not a failure and the pane does not draw it as one;
    - the `note` is required (the reason) and goes into `notes:`; `ended:` is written;
    - an awaiting line loses its wait record, and a temporary window set until the line ends with it;
    - a `done` or `dropped` line is refused. Nothing rewrites an existing `failed` line by itself: the parent re-marks one `dropped` with a note when it was closed by decision (failed→dropped, `ended:` becomes today);
  - any other current status is refused.

  A mark to `failed` or `dropped` that leaves pending or backlog lines with an `after:` on it adds a line naming them (§ A dead `after:`).

  `note` is appended to the task's `notes:` as `{from, date, text}` (`from` default `mark`). A write lands only while the file still reads as the pick read it — a hand edit in between makes it plan again, never lost.
- An unknown task key this server does not know (written by newer code) is kept on write and inert for the pick. `queue_next` / `queue_mark` name it (`unknown key priority on X: ignored by this server`); `queue_add` / `queue_edit` still refuse it in their input.
- `queue_add({ queue?, file?, task, after_id? | before_id? })` — a new task (`{id, status?: pending|backlog, …}`) after / before a task, else last. It writes the line's `added`, `base` and `text_hash` (see the task keys above). It is refused unless a pick reads it as meant:
  - a new id;
  - known keys only;
  - every id in `after:` a task of the queue, none of them a `failed` or `dropped` line with no `split_into` (it could never be admitted), and no cycle (prose beside the ids stays a manual condition);
  - a one-word `workflow:`;
  - a `repo:` that resolves;
  - a `difficulty:` of 1..10, **required on a pending line** (`B: difficulty: <1-10> is required on a pending line`; `backlog`, `parked`, finished and `model: —` lines need none);
  - a `kind:` of bug|feature|research;
  - a `priority:` of urgent|high|normal|low.
- `queue_add_batch({ queue?, file?, lines, after_id? | before_id?, split? })` — many tasks (`lines`, each as `queue_add`'s `task`) in ONE write under the lock, or none.
  - The whole list is judged as `queue_add` judges one line, and as one list: new, unique ids; `after:` naming a task of the queue or of the list; no cycle across both; `difficulty:` on every pending line.
  - A refusal names every failing line (`line 2 (S2): …`) and the file is not touched. The queue must exist.
  - The lines go in order after `after_id`, before `before_id`, else last.
  - `split: <ID>` is the split mark. That line must be `running`. In the same write it ends `failed` with `ended`, a note `split into …` and `split_into:` the new ids, and every new line gets `split_from: <ID>`.
  - Why `failed` and not a new status: every reader of a line's end (the pick's `after:` wait, the archive's kept-when-named rule, the owed step, the pane) already treats `failed` as ended and not landed. A `split` status would be a new case in each of them; `split_into:` says what happened without one.
- `queue_edit({ queue?, file?, id, set?: { field: value }, append_note?, from? })` — fields of one task, and/or a note appended to `notes:`.
  - `""`/null removes a field; a set field keeps its place, a new one goes in key order; `after`/`touches` take a list or a comma-separated string; `text` is written as a block scalar.
  - The fields are checked as `queue_add` checks them, so an edit that leaves a pending line (not parked, not `model: —`) with no `difficulty:` is refused, while a line written before the rule stays editable. The status stays `queue_mark`'s.
  - Setting or widening `after:` on a running line answers with a warning: `after:` gates only admission, so the line keeps running and its driver is not told. The warning names the dependencies not done; the edit is still recorded for a rerun. All dependencies done, or a pending line: no warning.
  - An edit of `text`, `touches`, `owner` or `sweep` that changes the brief, or of `repo` to another value, rewrites `base` (at the HEAD of the line's repo then) and `text_hash`; any other edit leaves them.
  - The answer is the task as written, then `<key>: was <value>` for every value the edit replaced or removed, so a wrong edit is undone from the answer. A changed `text` is named by its old `text_hash`.
  - To read a line, do not edit it: `status({ session_id, key: "queue_line" })` on its task session answers the line as YAML, from the queue's archive once archived.
- A `touches:` entry that `queue_add`, `queue_add_batch` or `queue_edit` writes must name a path: a `/` or `.` in it, a file or directory of that name in the line's repo, or a `(new)` mark. An edit judges only the entries it adds.
- `queue_header` sets header keys under the lock. It takes `queue`, `file`, `batch_size`, `reason`, `until`,
  `archive_after_days`, `lessons_every`, `reserve_slots`, `exclusive_hold`, `overlap`, `base`, `review_base`,
  `land_test`, `record_file`, `land_branch`, `land_mode`, `merge_driver`, `record_merge`, `layout_check`,
  `sync_build`, `executor`, `stale_task_after`, `starved_after`, `agent_ping_after` and `agent_parent_after` (all optional):
  - the window: `batch_size: N` with `reason:` (`0` pauses ordinary lines; the two go together);
  - with `until: "<TASK-ID> done"` the window is temporary:
    - the header keeps the window and reason it replaced as `window_until:`;
    - the mark of that line that leaves `running` (`done`, `failed` or `released`, by `queue_mark`, `wf-queue` or the engine's own terminal mark) puts them back and says so in its answer (`batch_size 4 → 3  # …`);
    - a line already `done`, `failed` or `dropped`, or an unknown one, is refused (the window would never end), and so is a second temporary window while one is pending;
    - a plain window set meanwhile drops the pending revert, and the answer names it;
  - and/or `lessons_every: N` (a whole number ≥ 1; `null` removes it, restoring default 5);
  - and/or `archive_after_days: N` (a whole number ≥ 1; `null` removes the key);
  - and/or `reserve_slots: N` (a whole number ≥ 0; `0` or `null` = none, § Reserve slots);
  - and/or `exclusive_hold: yes|no` (`no` turns off the hold of a waiting exclusive line, see the pick rules; `null` removes the key = on);
  - and/or the limits, each a whole number of minutes ≥ 1, `null` removes it:
    - `stale_task_after` (default 60): a task session stale that long is raised to the parent;
    - `starved_after` (default 60): an `urgent` or `high` line skipped for overlap that long raises `STARVED`;
    - `agent_ping_after` (absent = no watch unless a state sets `ping_after`) and `agent_parent_after` (default 10): [A silent agent](/action-states#a-silent-agent-—-ping-first-then-the-parent);
  - and/or the run's own keys, each `null` removes: `base: ["<abs repo>=<sha>"]`, `review_base: ["<abs repo>=<sha>"]`, `land_test: <command>`, `record_file: <file>`, `land_branch: <branch>`, `land_mode: linear|merge`, `merge_driver: <name>=<command>`, `record_merge: ["<name>"]`, `layout_check: <driver>[,<driver>]=<command>`, `sync_build: <command>`, `overlap: paths|files`. A bad value (a relative `base` or `review_base` path, a multi-line command, a `merge_driver` with no `<name>=`) is refused with nothing written. With the hand edit refused, this is how a flow sets them.
    - `review_base` has the shape of `base`: the sha the cross-check reviewed up to, so its next visit diffs only the refill's delta.
    - A set replaces the whole list: give one entry per repo in ONE call.
  - A window that GROWS (`wf-queue --batch-size` too) nudges what the engine does not move itself: a dispatcher at `collect` moves only on a land's `slot_free` or main's `refill`.
    - When a live dispatcher session holds the queue (a root, not suspended session whose context names that `queue_file` and a `task_workflow`), the answer adds one line per such session: its id, its state and the exact call.
    - A dispatcher agent holds the session: `SendMessage({ to: "<agent id>", message: "lines added" })` at `collect` (only when a pick would admit lines now; with the plan pane the engine takes the `refill` itself, see § Queue write picks), `message: "retry"` for one still at `paused` (§ Queue write picks: the engine takes `retry` itself).
    - The main conversation driving the session itself: `transition` `refill` / `retry`.
    - At `dispatch` or `pick` the line says to send it once the session stands at `collect`; at another state, or for a shrunk window, nothing is added.
    - No hook does it: a PostToolUse hook cannot `SendMessage` an agent, and a `transition` it made would hand the next prompt to the hook instead of the agent that drives the session. The caller of `queue_header` sends.
    - The plan pane uses `$.session.send` for agent nudges and `$.prompt.submit` for a wake owed to its own conversation.
    - A send to an agent the user stopped is refused by the host ("Only Claude's own message from the main conversation can resume it", or "stays stopped until the user asks"); only the main fallback, or in the second case only the owner, wakes it.
    - A hand edit of the queue file is noticed by nothing (and an agent's is refused, § Hand edits are refused): send the dispatcher the same message yourself.
  - One call sets the window, a key or several; a set of one leaves the other keys as they are. The window and the keys listed above are all that is settable here; any other header key is set by the user in a terminal.

**Queue write picks**

An MCP queue write or human-wait answer that opens admission runs or queues a pick for the linked dispatcher. The owning Claude Code conversation's workflow module sends the wake even with the plan pane closed.

- The writes are `queue_add`, `queue_add_batch`, `queue_edit`, and `queue_mark` to a status other than `running`. Full windows and blocked lines wait for an eligible pick.
- At `collect`, the engine takes the dispatcher's `slot_free`. The picker admits lines under the queue lock and records `wake_owed` when it reaches `dispatch`.
  - A linked dispatcher at `collect` uses `refill: pick` if it has no `slot_free`.
  - The `Last pick:` block of `status` at `collect` is headed `(computed <time> under batch_size N)`. After the header's `batch_size` or `reserve_slots` changed, it adds `stale: header changed since` and the window now: its counts are the old window's, so refill for a current pick.
  - At `dispatch` or `pick`, the engine records `slot_owed`. The next pick runs when the dispatcher returns to `collect`, held parent answers or not.
- The module scans for wakes on sessions with its conversation ID before reading the pane's dashboard and queue data. It claims the record and uses `$.session.send` to deliver `dispatch`. A window raise through the pane no longer sends `lines added` at `collect`: the engine takes the pick itself (below).
  - A queued send stays unconfirmed until the workflow session shows progress. After 30 seconds without progress, the next refresh asks main to resume the linked agent with `SendMessage`.
  - A delivered wake whose cause still stands (a held parent answer, or a session at `dispatch`) is sent again 5 minutes later, 3 sends in all (`context.owner_wake_retry`). Then that wake is sent no more, and main is asked once (the message is dropped if the cause clears first) to run `SendMessage({ to: "<agent>", message: "dispatch" })`, or to replace the agent.
  - A refused send remains owed. A refusal that says the agent "was not resumed", or an agent that is ended or gone from the host's list, makes the module ask main to resume it.
  - A refusal that says the work stays stopped until the user asks gets no main handoff, since main cannot resume it either. The pane shows a line naming the agent and logs it once.
  - Any other refusal of a listed live agent is retried on refresh and logged once.
  - If the host reports that the link is gone, the module asks main to spawn and link a replacement. The handoff to main is recorded separately from dispatcher progress.
  - The dispatcher's next transition normally clears the wake. Relaying the last held parent answer clears an answer wake even when the dispatcher stays at collect.
  - Automatic delivery requires a conversation ID and a workflow module that supports dispatcher wakes. If delivery is unavailable or unconfirmed, use the manual wake named in the reply from the conversation that spawned the dispatcher.
  - The watchdog uses the same wake for each new stale episode at `collect`, even without queue writes. The engine records the `NEEDS-PARENT … reason=stale` line for main; the dispatcher only reads `status` for the stale session itself.

- For a dispatcher at `report`, `collect`, `dispatch` or `paused` without a linked agent, the engine records `main_wake_owed` with the action for the main conversation that owns the session.
  - The pane claims the wake ID under the session lock and records the sender’s PID and process start time. It holds the claim until the prompt starts a turn. A refused or dropped prompt releases the claim. The pane logs and retries a failed release or confirmation on refresh.
  - Answering or acknowledging a task question removes it from the pending main wake. Other unanswered questions remain, and preparation reads their current text. A conversation process submits a wake ID at most once while it lives.
  - An answer recorded after the last preparation read can still reach main once because that read and prompt submission are separate host operations.
  - Delivery to main is at least once. If the sender exits before acknowledgment, the next pane can reclaim the wake and submit the prompt with the same ID. Main reads the dispatcher’s current state before acting. The write’s reply also gives the next transition or status call.
  - With the dispatcher opt-in on, the message includes the DRIVER block and any refill needed before spawning. With the opt-in off, main takes the available refill and follows the dispatch prompt.
  - A pane window raise at `collect` is taken by the engine, never by the agent: it runs `slot_free` or `refill: pick` itself and wakes the agent (`dispatch`) only when that pick admitted lines. A raise that admits nothing wakes nobody.
  - A dispatcher with no pick route at `collect` still gets the `window-refill` wake.
  - The same raise at `dispatch` records the wake for a linked agent. If the host says that agent is gone, the pane uses the same claim to ask main to replace it using `dispatcher_call`.
  - Without admissible work, the engine records no main wake.
- At `report`, these MCP writes, `queue_header` and a grown `wf-queue --batch-size` run `refill: pick` for a linked dispatcher when a pick can admit work. Its usual `dispatch` wake follows admission.
  - The report refill rechecks admission under the session lock. Both `report` and `collect` publish the pick's action claim with the move, so two automatic writes cannot claim the same pick.
  - If the picker reaches `pick_failed`, the reply names the session and state. When `retry` is available, the owning conversation gets the call and other writers are told who must take it.
  - A project override of `report` must add `refill: pick` under `transitions` to opt in.
- At `paused` the same writes run `retry: pick` for a linked dispatcher when a pick can admit work: a raised window, or an urgent or answered line a reserve takes.
  - The engine wakes it at `dispatch` and retires the undelivered `HANDOVER` of the pause.
  - A raise that admits nothing leaves the session at `paused`, and the answer names `retry`.
- At `cross_check` main reads the run's diff, so nothing cuts it short. A window raise or queue write that lets a pick admit a line is owed (`refill_owed`).
  - `refill` is open at once. On `done` the session reaches `report` and the engine takes `refill`.
  - A project override of `report` needs `refill: pick` for this too.

- Archive (no MCP tool): keeps the queue file small.
  - The header key `archive_after_days: N` (set with `queue_header` / `wf-queue --header-set`; absent = no archiving) makes every pick (`queue_next`, `wf-queue`), under its lock and before admitting, move the `done`, `failed` and `dropped` lines whose `ended:` is more than N days ago to `<queue>.archive.yaml` beside the queue (`queue.yaml` → `queue.archive.yaml`), appending, under the queue's lock. The line is moved whole, its text and notes unchanged.
  - A line with no `ended:` stays; a failed or dropped line an open (pending / running / backlog) line's `after:` names stays.
  - An `after:` naming an archived id is resolved through the archive (done passes, failed and dropped wait), `queue_add` refuses an archived id as taken, and `queue_mark` on one says it is archived.
  - Archive first, queue second: a crash between leaves a line in both and the next run only removes it from the queue.
  - A second run moves nothing; a dry-run pick writes nothing; the pick's summary says how many moved; a non-numeric value refuses the pick.
  - The manual form is `wf-queue <q> --archive --older-than <days> [--include-unended] [--dry-run]`. A line with no `ended:` stays unless `--include-unended`; the answer gives the count and the queue's bytes before and after.
  - A line held in both files (a crash) is archived from the queue's copy: the fresher one replaces the archive's.
  - `wf-queue <q> --restore <ID>` (CLI only, no MCP tool) moves one archived line back into the queue under the lock, whole, with its status and `ended:` and a `restored:` day (today). The next auto-archive counts the line's age from that day, so a restored old line stays N days. The order is queue first, archive second; a line already in both files loses only the archive's copy.
  - `wf-queue --convert … --into <queue>` refuses an id the archive holds, as `queue_add` does.
- All of them write under the same lock and re-plan on a changed file, so an edit never drops a status an exec set at the same moment — add and change tasks through them, not by editing the file with a script while a run is live.

**From an exec**

- `"$WF_PLUGIN_ROOT/scripts/wf-queue" [<file>|--queue NAME] [--dry-run] [--explain|--explain-all]` (also the `wf-queue` bin) prints `ID<TAB>model<TAB>effort<TAB>repo<TAB>workflow<TAB>difficulty<TAB>kind` per admitted task, and the summary on stderr.
- `-` = no workflow (the dispatcher's `task_workflow`) / no `difficulty:`; `workflow` is the line's own, else the header's, else `research-task` for a research line of a repo that has it; `kind` is `feature` when the line has none.
- A row admitted into a reserve slot ends with a `reserve` column (after `resume=<session>` and its optional `driver=<id>` on a resumed line).
- Exit codes:
  - 0: admitted;
  - 10: none, but running tasks run;
  - 11: none and nothing runs (done);
  - 12: none, nothing runs and only window 0 keeps a line out (paused, whatever `reserve_slots` is): an open window would admit one;
  - 2: error.
- Further forms:
  - `--done|--failed|--release|--running|--promote|--shelve <ID> [--note T] [--from W]`; `--drop <ID> --note REASON`: `queue_mark` `dropped` (the reason is required); `--failed|--release <ID> --if-running`: a line that is not `running` is left as it is (no refusal), which is how a pipeline's last step marks a line it may already have marked; `--running <ID> --retry`: failed→running, `difficulty:` +1; `--running <ID> --force REASON`: mark a line the picker would not admit;
  - `--header <key>`;
  - `--add '<YAML mapping>' [--after ID|--before ID]`;
  - `--add-batch <FILE|-> [--after ID|--before ID] [--split ID]` (`queue_add_batch`: a YAML list of tasks, or a mapping with `tasks:`; `-` reads stdin; exit 2 and the file untouched when any line fails);
  - `--edit <ID> [--set key=value]… [--append-note T] [--from W]` (`key=` removes);
  - `--batch-size <N> --reason T [--until "<ID> done"] [--defer-wake [--conversation ID]]` commits the window and records a grow's pending `window_wake` in the same write. The pane supplies its conversation ID. Repeating the target size retries the pending wake with its original conversation ID.
  - `--header-set reserve_slots=N [--defer-wake [--conversation ID]]` records the same `window_wake` when the raise
    makes a line admissible (`knob: reserve` in the record); without `--defer-wake` it is processed at once.
  - `--window-wake` processes a deferred wake. To deliver a dispatcher-start request, the pane uses `--window-wake claim WAKE_ID CONVERSATION`, then `prepare WAKE_ID TOKEN`. At turn entry `authorize WAKE_ID TOKEN CONVERSATION` returns the start instructions only if the owned request still matches, the queue can admit work and no dispatcher exists. It checks under the queue lock. The pane uses `confirm WAKE_ID TOKEN` after attaching instructions or `release WAKE_ID TOKEN` on failure, and retries failed acknowledgments on refresh.
  - `--window-wake` identifies an unowned start request with `window_wake_start_unowned WAKE_ID`. The pane's explicit recovery uses `--window-wake recover WAKE_ID CONVERSATION` to assign and claim it under the queue lock while it is still needed. It returns a claim token. Future claims require that conversation, even after a release.
    A wake recorded without a conversation ID still prints a start instruction for the CLI caller when applicable.
  - `--header-set KEY=VALUE [--reason T]` sets `archive_after_days`, `lessons_every`, `reserve_slots`,
    `exclusive_hold`, `overlap`, `base`, `review_base`, `land_test`, `record_file`, `land_branch`, `land_mode`,
    `merge_driver`, `record_merge`, `layout_check`, `sync_build`, `executor`, `stale_task_after`, `starved_after`, `agent_ping_after`
    or `agent_parent_after`. `key=` removes the key; another key is refused. The reason is echoed, not written.
  - `--archive --older-than <days> [--include-unended] [--dry-run]`;
  - `--restore <ID>` (an archived line back into the queue);
  - `--lessons <ID> --records FILE… [--triage FILE] [--repo DIR] [--workflow NAME]` (a landed task's lesson records as queue lines and triage rows; see "Lesson records");
  - `--lessons-take [--triage FILE]` (prints the triage file and empties it under the lock, after the rows are written out: a failed write leaves them in the file).

#### Human waits

A task that needs its owner's look (a preview to compare, a decision only the user can make) waits at a state with `human:` ([Workflow YAML](workflow-yaml.md#human-wait-human)) and gives its window slot back meanwhile.

**The line's statuses**

- Entering the wait moves the line `running` → `awaiting` and writes `human_wait: {since, session, state, question, show}` on it. The window counts running lines only, so the next pick admits another line.
- The awaiting line keeps its `touches:`, `owner:` and `exclusive:` claim: a line that overlaps it still waits. `after:` it waits too: it is not done.
- Exception: a wait whose state sets `frees_touches: true` (`human_wait: frees_touches:` on the line; the engine-task `blocked_ask`) gives up its `touches:` claim, so an overlapping line is admitted. `exclusive:` and `owner:` stay.
- Nothing else takes it: the pick admits pending lines only, and `queue_mark` refuses a mark from `awaiting`.
- With lines awaiting and none running the pick exits 10 (wait), not 11, and a dispatcher's `stalled` is refused.

**The answer and the resume**

- `answer({session_id, route, text?})` (or the dashboard's form) records the owner's answer on the session and `answered:` / `route:` on the line's `human_wait:`. The engine runs or queues a pick for a linked dispatcher and the owning conversation's workflow module sends the wake. A main-driven session receives its `refill` instruction in the reply.
- The next pick admits answered lines first, before any pending line, by priority, then the longest wait. Each is a row with an eighth column `resume=<session>` and, when linked, `driver=<id>` (`queue_next`: `resume: <session>`): the line goes `running` and its `human_wait:` goes.
- With the window full the answer waits for a free slot, unless the header sets `reserve_slots` (§ Reserve slots below).
- A driver that takes the route before any pick is held to the same rule: while the window and the reserve are full the move is refused, nothing is written and the line stays `awaiting`. It succeeds once a slot frees.
- A session that leaves its wait takes the urgent task offset (+20) of its pool priority, so its gate does not queue behind ordinary tasks.
- The dispatcher starts nothing for that row (`queue_next` prints it `RESUMED (running)`): it SendMessages the linked driver named on the row. Only if that message fails does it spawn from `driver_call`. If no driver is linked, it checks status and spawns a declared driver or drives the session itself. The driver stands at the wait, sees `HUMAN-ANSWER route=<r>`, and takes `<r>`.
- A pick that resumes a line writes `resumed: <time>` on it (engine-written, refused as input).

**A driver that does not take the answer**

- The workflow module also sends the linked driver its wake once the line runs, and records what the host said of the send. It sends nothing while the line waits for a slot, and nothing under module mode, which wakes and re-spawns its drivers itself.
- A refused send means the driver is gone. The dispatcher (or the main conversation) is woken at once, and `status` shows `STALE: … driver gone: re-spawn from driver_call`. For an agent the user stopped the line says to ask them first.
- The backstop is the wait state's `stale_after` (default 30 minutes). A driver that took no step and wrote no transcript line in it, counted from the answer, the delivery or the resume, gets the same verdict.
- Linking a new driver ends the verdict.

**The gate**

- `queue_mark … done` of a line with `human_gate:` is refused until `human_passed:` is written. The engine writes it when an answer the state `passes` is taken; a new wait drops it.
- `wf-queue <q> --gate <ID>` exits 10 (and prints the kind) while the gate is due, 0 otherwise.
- Bundled `batch-task`: a reviewed MERGE goes to `look_route` (that check), then to `owner_look` (`go` → the land, `fix` → the worker with the owner's words in `owner_words`, `close` → blocked) or straight to the land.
- A line whose text asks for an owner's look (`HOLD BEFORE LAND`, `owner's approval`, `look: true`, …) without `human_gate:` gets a warning from `queue_add`, `queue_edit` and the pick. It is never refused.

**What a waiting task holds**

- The session keeps its worktree, context and stack. Its driver ends with `AWAITING task=<ID> session=<P> question=…`. The engine records that line itself when the session enters the wait (a hand-back, see "What reaches the main conversation"), so no agent relays it.
- The owner's plan pane raises one host notification, `<ID>: <first line of the question>`, per new unanswered wait (no agent relays it): the state directory's `owner-notified/` holds one record per line, session and wait start, so a refresh, a restarted module or a second window announces it once, and an answered or left wait never does. The pane log pairs the mark time with the notification time.
- A notification call that fails with an error is logged once for the wait and not tried again.
- The wait's `stop:` command (a preview server) is the session's: the pool does not count it. It runs when the session ends.
- An abort at the wait, or the suspended session's expiry, fails the awaiting line with a note.

**Migrating a project's own hold state**

- A hold that asks the parent (`ask: parent`) after a green review keeps the window slot: give it `human:` with the same routes, and put `human_gate: <kind>` on the lines instead of a flag in their text.
- Separate visit counters for the owner's rounds (an `extra_fix` beside `work`, a `review_look` beside `review`) are no longer needed: each answer starts a new round of the caps.
- A hold's preview server: start it in the exec before the wait, and give the wait its `stop:`.
- The `human_gate:` refusal comes at the `done` mark, after the merge. A land flow that does not extend `batch-task` must run `wf-queue <q> --gate <ID>` before it merges and route exit 10 to its `human:` state (as `batch-task`'s `look_route` does).
- A task's NEEDS-PARENT that only the user can answer (a permission, a taste call) and that need not keep the slot: route it to a `human:` state.

**Converting the old Markdown queue**

Converting the old Markdown queue (`- [m] ID | key: value | … |` lines under `## Tasks`) is done once:

- `wf-queue --convert <old.md> [--status S]` prints the YAML.
- `--into <new.yaml>` writes it. `--status pending` is refused, exit 2 and no file written, when a line has no `difficulty:`, as for an append.
- `--into <existing.yaml> [--status backlog]` APPENDS the old file's open (not done) lines with that status. `--status pending` is refused, exit 2 and the file unchanged, when an appended line has no `difficulty:`, as `queue_add` refuses it.
- The task keys the converter reads from a row are `model`, `effort`, `after`, `touches`, `owner`, `repo`, `workflow`, `exclusive`, `difficulty`, `kind`, `priority` and `sweep`; `sweep:` lands in the task's `sweep` key, not in its text.
- Marks map to statuses (`[-]`/`[~]` → done with a note), `⏸` → `parked`, fields before the first metadata field and later `(<who> <date>…)` fields → `notes`, the rest → `text`; a twice-used id gets a `-2` suffix.
- `wf-queue --convert <config.json> [--into <config.yaml>]` turns a JSON config (pool `config.json`, `pool-gate.json`, `read-only-commands.json`) into the YAML the engine now reads.
- A task row the converter cannot read refuses the conversion with its line numbers (a done row without an id is skipped and named on stderr).
- An append under `--into` takes the queue's lock and says how many tasks it added — none is an error.

**Migrating (do it before running the new engine):** the engine reads YAML only and ignores a JSON config, naming the command on stderr (`workflow: <x.json> is ignored …: wf-queue --convert <x.json> --into <x.yaml>`), the pool gate's shell fast path included. Convert each, then point the dispatcher's `context.queue_file` at the new queue:

```sh
wf-queue --convert ~/.claude/workflow-pool/config.json --into ~/.claude/workflow-pool/config.yaml
wf-queue --convert <proj>/.claude/workflows/pool-gate.json --into <proj>/.claude/workflows/pool-gate.yaml
wf-queue --convert <proj>/.claude/read-only-commands.json --into <proj>/.claude/read-only-commands.yaml
wf-queue --convert <proj>/.claude/batch/<name>.md --into <proj>/.claude/batch/<name>.yaml
wf-queue --convert <second>.md --into <proj>/.claude/batch/<name>.yaml --status backlog   # optional append
```

**The bundled `batch`**

The bundled `batch` drives a queue:

1. `plan_queue` (write or resume it; context `queue_file`, `task_workflow`);
2. `pick` (exec, routes on the exit code: `dispatch` / `collect` / `cross_check` / `paused`; a run its timeout cut is [tried again](#a-slow-pick));
3. `dispatch` starts one child session per admitted line in its repo;
4. `collect` advances them on agent notifications and re-picks on every freed slot;
5. one `cross_check` of the combined diff.

The child is `batch-task`:

1. `claim`;
2. `project_prepare` (worktree), then `recon_route` ([the optional recon](#an-optional-recon-before-the-work-recon));
3. `work` (a linked Claude worker session or a Codex run on the execute or fix row);
4. `work_check` (exec: one clean commit on the branch, no rebase left in progress; the shell-less `workflow:driver` runs no git itself);
5. `sync` (exec under the land lock: the branch rebased onto the repo's branch, § Sync and the land), then `sync_rebuild` (exec: the header's `sync_build:`);
6. `review_scope` (exec: the diff's class), then `fix_scope` (exec: [a prose-only fix round](#a-prose-only-fix-round-is-not-reviewed-again) goes to the land);
7. `review` (a read-only Claude or Codex reviewer, with verification on later rounds; FIXES → `work`, or [`review_risk`](#rarer-findings-the-user-chooses));
8. `project_land` (the land + `land_test` under the repo's land lock). Its exit 4 prints the repo state, and a timeout goes to `land_timeout`; `stop` goes through `stop_state`, an exec that records `repo_state`;
9. `mark_done`;
10. `cleanup` (the worktree, then the branch: an ancestor of HEAD, or found by its `Slice: <ID>` trailer on HEAD's history; neither → kept).

#### One worktree per task

Every task runs in its own git worktree, made by the engine's `project_prepare` exec step. Parallel agents never touch one checkout.

- The branch is rebased onto the repo's checked-out branch and landed under one lock, as one commit: a clean, linear history (the default `land_mode: linear`; `merge` lands a `--no-ff` merge).
- `cleanup` removes the worktree and the branch. No agent does git bookkeeping; every step is a deterministic exec.

**Sync and the land**

The task's git bookkeeping is exec steps, run by `scripts/batch-sync.sh` from the repo's main checkout. No agent rebases or merges.

- `sync`, after `work_check`: the branch is rebased onto the commit the repo's checkout is at. The header's `merge_driver: <name>=<command>` runs as `git -c merge.<name>.driver=<command>` (the repo's `.gitattributes` names its paths `merge=<name>`).
- `sync` holds the repo's land lock: a land moves HEAD before its `land_test` and takes it back when red, so a rebase outside the lock could carry another task's unverified commit.
- `sync_rebuild`, outside the lock: `sync_build:` runs in the worktree whenever the branch's tip is not the one it last passed on (context `built_sha`). A red or interrupted build runs again on the next sync.
- The sync's stdout is the branch's tip, recorded as `reviewed_sha`: the commit the reviewer reads. A heir whose `work_check` routes around `sync` sets `reviewed_sha` itself.
- A conflict leaves the rebase STOPPED in the worktree, not aborted (exit 7), and goes to `sync_conflict`. The driver sends the worker the conflict: resolve keeping both sides, `git rebase --continue`. Its DONE → `work_check` → `sync` → a review of the resolution. `max_visits: 3`.
- A red `sync_build` (exit 8), a dirty worktree or a refused rebase (1) goes to `sync_failed`: `fix` is a round of `work`, `retry` runs `sync` again.

The land, under the lock, by the header's `land_mode:`:

| `land_mode` | The land |
|---|---|
| `linear` (absent) | rebased again if the repo's branch moved (a conflict: exit 7 → `sync_conflict`); its commits squashed into ONE commit with a `Slice: <ID>` trailer, made on the branch; a fast-forward |
| `merge` | `git merge --no-ff`, as before: a merge commit per task |

- The trailer is what the plan pane's Done tree reads (`git log --first-parent`), and what `cleanup` finds a branch landed as another commit by.
- `land_test:` runs after either. Red takes the land back with `reset --keep`; the squashed commit stays on the branch for the fix round.
- A project heir that overrides `project_land` keeps its own land. Switching it to the linear land is its own change.

**From a plan.** A plan has two levels:

- A TASK can be tested, reviewed and landed on its own and leaves main green.
- A STEP cannot, or is too small to pay for its own gate, and shares its task's check, review and land.

`planning` writes a `## Tasks` table (`id`, `after`, `touches`, `difficulty`) with the steps under each task, and the plan's `## Workflow` section ends with a `Tasks: <N>` line (after the byte-exact Resume line the start hook reads).

After approval entry's `route_execution` reads it:

- one task → the plan's execution workflow as before (`coding` fans independent files out itself);
- two or more → `enqueue_plan` checks every `touches` path and `after`, `queue_add`s one self-contained line per task into the project's queue (`plan-<slug>` with its window set, or the queue of a project's `batch` heir), and runs `batch` or the heir. The bundled `plan_queue` resumes the handed-over queue; the pick then decides parallel or sequential by `after` / `touches` / `owner`.

A task one of whose `touches` paths cannot be checked gets no `touches` at all (it runs alone).

`touches` is a claim the land does not verify: `project_land` is a rebase (or `git merge --no-ff`) plus `land_test`, so a wrong claim is caught only as a textual conflict or a red test, and `batch`'s `cross_check` reads the seams.

Nothing is queued before the plan is approved. A heir of `batch` (`extends: batch` in the project's workflow files) gets the lines in its own queue with its header untouched, and a pass that fails halfway parks its lines (`parked: true`) before the plan is revised.

**A project's own procedure.** A project with its own procedure is a heir: `extends: batch` with `plan_queue` as an exec that sets `queue_file` and `task_workflow` (`context_set:`), and a task workflow of its own or `extends: batch-task` overriding `project_prepare` / `project_land`.

#### Difficulty → model and effort (`model_table:`)

Interactive workflows use it too: bundled `coding` and `bug-fix` declare an `execute` + `review` stage table (no `escalate`).

A `difficulty` set at `start` or by the plan state (`think` / `diagnose`, from the rubric below) makes their implementer and reviewer spawns use `model_execute` / `model_review` and the `effort_*` keys. Without a difficulty those keys stay empty and each prompt's prose rule applies.

Rubric, by the work:

| Difficulty | Work |
| --- | --- |
| 2 | one function |
| 3 | one owner |
| 4 | a few files at one owner |
| 5 | a new rule or command on existing parts |
| 6 | a new shared component or config key |
| 7 | cross-file typing or an unknown cause |
| 8 | a contract moving across packages |
| 9-10 | a whole-tree redesign that must be split |

+1 when the premise is a stale measurement or a hypothesis.

A workflow declares model choices by stage and difficulty. This example runs planning at difficulty 7 or higher.

```yaml
model_table:
  stages:
    plan:
      7-8: opus xhigh
      9-10: fable xhigh
    execute:
      1-3: haiku low
      4-6: sonnet high
      7-10: opus high
    review:
      1-10: opus high
    review_verify:
      1-10: sonnet high
    fix:
      1-6: sonnet high
      7-10: opus high
  escalate:
    work: 3
  review:
    light: sonnet medium
```

**Stages**

- Supply ranges in ascending difficulty order using `N-M` or `N` for one difficulty, within 1–10. Ranges cannot overlap. Each value is `<model> <effort>` or `{ model, effort }`. Review classes accept the same choices, including the Codex object form below.
- `stages.execute` is required. Both `execute` and `fix` (when declared) must cover 1–10. Other stages can omit difficulties.
- A state belongs to the stages whose `{{context.model_<stage>}}` it reads. If none of those stages has a range at the session's difficulty, the engine follows the state's `on_skip: <target>` without entering it. A state that can be skipped must declare an existing target. Without a difficulty, the state runs as usual.
- Skips leave the stage's model, effort and account keys empty. History records, for example, `skipped plan: stage plan has no model for difficulty 5`.
- Stage names match `^[a-z][a-z_]*$`, with `model`, `effort`, `step` and `reached` reserved. Declare each stage a state reads in the workflow’s YAML table.
- The ledger records the choice of each stage actually entered in `stages_first`. To tune a bundled workflow, replace its `model_table` in an heir.

Migrate old workflow tables and settings files before restarting the engine with
`wf-validate --convert-model-table <file>...`. It rewrites workflow YAML and JSON in place and
replaces project settings JSON with YAML. It reports the changed paths and leaves converted
files alone. See [Local settings](#local-settings-and-model-rows).

**What the engine does with the table**

- `context_set` of `difficulty` (the claim sets the queue line's) makes the engine write these into the session's context:
  - `model`, `effort` (= the execute row), `model_step` (its row, 1-based) and `escalations`;
  - `model_<stage>` / `effort_<stage>` for each matching range and `model_reached` for the reached escalation thresholds.

  The `context_set` answer names them (`model_table: difficulty 5 → sonnet/high (row 2 of 3) [execute sonnet/high, …]`), and a `model` line goes into the history. Under a table a `difficulty` outside 1..10 is refused.
- On state entry (start, transition, action route, skill gate, push or pop) the rows are recomputed:
  - the difficulty's own row plus one per `escalate` entry whose state has been visited at least N times in that frame, capped by the last row;
  - for the `execute` and `fix` stages only; the other stages keep the difficulty's row;
  - a move rewrites the stage keys only when an escalation moved, so a value an agent set itself stays until then.
- Setting `review_class` writes `review_model` and `review_effort` from the class entry, falling back to the review range and then the execute choice. A covered review range also gets `model_review` and `effort_review`.
  - Changing the executor or fallback reselects an active class choice. A Codex class writes `account_review` and `accounts_review` with a covered review range or in a table with no review stage. A declared review gap leaves those stage keys empty.
  - An exec's `context_set` sets it, e.g. `scripts/review-class.sh <base> <tip>`.
  - `light` when every changed path is a test or a doc: `docs/` / `specs/` at the repo root, `tests/` / `__tests__/` anywhere, `*.md` / `.rst` / `.adoc`, `*.test.*` / `*Test.*`, CHANGELOG / LICENSE / README.
  - A nested `docs/` package, a `.txt` build file, `docs/**/.vitepress/` and any script (`.ts`/`.js`/`.vue`…) under `docs/` / `specs/` are code.
  - Else `code`; doubt is `code`.
  - `REVIEW_LIGHT_PATHS` overrides the light regex, `REVIEW_CODE_PATHS` the code one, checked first.
- Escalation is per session: fix rounds, and a blocked re-entry within one session.
  - A workflow whose `blocked` state routes back to work declares `escalate: { blocked: 1 }` (its first entry already moves the row up for the work that follows).
  - Retrying a failed line raises its `difficulty:` by one in the queue (at most 10). Bundled `batch-task` can then reuse its blocked session. It reads the new difficulty and starts a fresh attempt with its own escalation visits.
  - A line without `difficulty:` is retried unchanged.
- The table is the nearest one down the session's stack, so a sub-workflow without one runs under its caller's; a heir inherits its base's table unless it sets its own whole.
- Each `escalate` key names an existing state. Claude efforts are `low`, `medium`, `high`, `xhigh` and `max`.

#### A stage on Codex (`codex:` rows)

A row may run its stage on OpenAI Codex CLI (`codex exec`, signed in with a ChatGPT plan) instead of a Claude agent. The engine, the gates, the land and the driver stay in Claude Code.

```yaml
model_table:
  stages:
    execute:
      1-3:
        model: codex:gpt-6.1-terra
        effort: high
        account: [codex-w1, codex-w2]
        fallback: opus high
      4-10: opus high
```

- A Codex row names its `account` (a name or an [ordered account chain](#an-account-chain)) and a Claude `fallback` written as `<model> <effort>`. Its effort may also be Codex's `ultra`. A Codex row can also set `service_tier`, shared across its accounts. Claude rows reject these Codex-only options.
- Map each `account` name to its `CODEX_HOME` directory under `codex.accounts` in
  `.claude/workflows/settings.yaml` or `settings.local.yaml`. The interactive default `~/.codex` is refused.
- A `codex:` row (in the workflow's own table or in the settings, `review` classes included) on a stage that a prompt spawns needs a workflow that runs the stage on Codex: an exec starts `wf-codex` (or `codex exec`), and an exec names the stage as `codex_stage` or the running exec reads its model. Both count only when reachable from `initial`, else the row is refused at load.
  - A stage no prompt spawns is left alone, and the engine's default rows are not checked.
- The row runs as Codex only for a task whose `context.executor` is `codex` (the line's or the header's `executor:`). Any other task runs the fallback, so a trial opts lines in one by one.
- Taken as Codex, the stage's keys are `model_<stage>` = `codex:<id>`, `effort_<stage>`, `account_<stage>` (the first configured account) and `accounts_<stage>` (all account names, comma-joined). Execute also has the bare keys. Configured bands and rows with a service tier also give `codex_account_chain_<stage>` and `codex_account_chain` as JSON launch entries. Fallbacks clear the account keys.
- In `claude` mode, a nonempty `executor_fallback` puts every Codex row of the task on its fallback. The `model` history line names the reason.

#### A stage on a second Claude account (`account:` on a Claude row)

A Claude row can name one of your other Claude accounts. Its stage then runs as a headless `claude -p` process signed in there, and the main conversation, the dispatcher and the drivers stay on the account of this session. Without an `account` nothing changes.

```yaml
# .claude/workflows/settings.local.yaml
claude:
  accounts:
    second: ~/.claude          # the config directory; the default one is allowed
model_table:
  batch-task:
    execute:
      1-10: { model: opus, effort: high, account: second }
    review:
      1-10: { model: opus, effort: high, account: second }
```

- The row applies to every task of the workflow; no `executor:` is needed. It names the plain model and one account. A list, a `fallback`, `ultra` and `service_tier` stay with Codex rows.
- The stage's `model_<stage>` reads `claude:<model>` and `account_<stage>` names the account. A workflow routes that prefix to `wf-codex`, as it does `codex:`. `batch-task` and `research-task` do.
- A row on a stage whose workflow has no such route is refused at load.
- Without `codex.on_failure: wait`, `executor: codex` lays Codex rows under your settings rows, so a row with an account wins for its stage. With `wait`, it is kept as an explicit Codex row is.

**The process.** `wf-codex` starts it as it starts Codex: the same lease, supervisor, brief, result file and run record. `WF_CLAUDE_BIN` names another binary.

- It loads the plugin of this engine, so the gates apply, and its workflow server acts for the process outside. It gets no session of its own: it may step only sessions below the one whose step started it, and `force` does not change that.
- The plugin's session hooks do nothing in it, so its end suspends no session and leaves no marker.
- It inherits no `CLAUDE*` or `ANTHROPIC_*` variable of this session, `CLAUDE_SKILLS_DIR` aside. Credentials are never read: only the directory is named.
- Several stages can run on one account at once. Each holds a pool lock `claude:<account>:<run>` that names it in `status` and `pool_status`.
- In `batch-task` a fix round, or a run after a limit, goes on in the worker's own conversation (`--resume`). When that run fails, a second one starts a new conversation.

**Permissions.** The process runs with the permission settings of its own account, and the engine adds nothing: no mode, no allow rule, no extra directory. Nobody is there to answer a question, so a call those settings do not allow ends the stage. `wf-codex` exits 78 and the task blocks with the call named, as in `Bash(npm test)`.

Claude Code sends no event for a file call that a path rule refuses. That one is taken from the stage's own answer, which the prompt asks for: `BLOCKED: permission refused: <the call>`.

Before the first run, sign in with that account, open the project once to trust its folder, and allow there what the stages do:

- the edits and commands of a worker;
- the workflow tools;
- the folder that holds the worktrees and their `.log` directories (`permissions.additionalDirectories`).

**At a limit** the stage waits for the reset of its own account, whatever `codex.on_failure` says. It never moves to another account by itself.

- The wait reads `claude limit wait: <stage> — <account> <reset>; retry <time>`. A reset more than an hour away is told to the parent once, as [a Codex wait](#when-every-account-is-limited) is.
- To go on at once on the account of this session, set `executor_fallback` on the task session to the reason, then `parent_answer` to `retry`. All later stages of that task run on their plain Claude rows.

`status` prints `CLAUDE ACCOUNTS: <stages> on account <name>`, and the plan pane writes `<stage> on Claude account <name>` under the running task. `stages_executors` records `claude:<account>`. The tokens of these runs are in `tokens_account`, apart from `tokens_codex`; the cost of each is in its line of `codex-runs-<session>.txt`.

The supervisor runs on macOS and Linux, as for Codex. The account of cloud sessions (`cloud_account`) is still the main session's.

#### Codex paths in `batch-task`

The bundled `work` prompt routes a selected `codex:` model through `codex` to `work_codex`
or through `codex_fix` to `fix_codex`. A fix uses the `fix` row when present and the execute
row otherwise. `codex_fix` takes the cause in `set.fix_cause`. A Codex FIXES verdict files the
fix list and returns to `work`. A stopped sync rebase also offers `codex_fix` from `sync_conflict`.

The bundled `review` prompt offers `codex` to `review_codex` for the first review and
`codex_verify` to `review_verify_codex` for verification. Both review the exact tip recorded
by `sync`. MERGE proceeds to the owner gate or land. FIXES on the third review blocks.
A failed stage follows the configured Codex failure policy.

The verdict line filed in `review_text` and `fix_cause` is the reviewer's own, fields included (`design=`, `open=`), followed by the engine's `review=<file> (tip <sha>)`.

A `fix` from `review` or `batch_codex_review_claude` (or a heir's state of that name) records `review_file` as `/tmp/wf-batch-logs/<task>/review.md`, where that route's reviewer files. It records `fix_cause` as the FIXES `set.review_text`; with no `set`, as the FIXES verdict line of that file. A `set` with its own `fix_cause` keeps it. The Codex review records both itself.

A route that files elsewhere records its own file: engine-task's `review_fixes_filed` records the `backups/slice-logs/<task>/review-N.md` its `review_filed` wrote.

The Claude and Codex reviewers ask FIXES only for an unmet requirement, a regression or real defect, or a missing test or pin the brief asks for. New edge cases, extra evidence, harness hardening and wording go under `## Follow-up lines` in the review. Queue those after the land; no engine step does. From round 2, FIXES covers only unresolved items and fix-round regressions. A replaced review prompt keeps its own rule.

A state named `work` without its own `signal_vars` signals `context.fix_cause` and `context.review_file` on a revisit. A heir's replaced `work` therefore gets the verdict and the review path in its short `Revisit #N` reply; `signal_vars: []` opts out.

The route follows the review's resolved model, not the line's `executor:`. A `light` review
resolves to a Claude model; if the driver still took `codex`, `batch_codex_mode` hands the
round to the Claude review. Each other exit of the Codex exec states to `blocked` prints its
reason, which the `blocked` prompt shows.

When the reviewed diff is empty (a research line commits
nothing), the Claude reviewer's prompt and the Codex review brief name the worker's `report.md`
as the deliverable to review.

An `extends: batch-task` workflow inherits these states and routes. A replacement for
`work`, `review`, `sync_conflict` or `blocked` must carry the corresponding prompt and
routes if it needs the Codex path. A replacement work check or sync chain must pass
the synced commit as `reviewed_sha` before review.

#### Rarer findings: the user chooses

From round 3, a reviewer whose new findings are rarer cases than the last round's adds a `## Trend` section to the review and `rarer=yes` to its verdict line. It states each open finding by real harm and probability.

`batch-task` then goes to `review_risk`, not to `work`. The driver hands the parent a `NEEDS-PARENT reason=review-rarer-findings`. The parent asks the user, or decides when none is at hand:

- `fix`: another fix round, with fresh `work` and `review` budgets;
- `accept`: the line lands with those findings open; queue them.

A Claude review is routed by the driver (`risk`), a Codex one by `batch_codex_review_route`. `engine-task` has its own review states and does not do this.

The bundled `coding` asks the same at `review_decision` and `cross_file`, with the round from `{{visits.review}}`.

Every `batch-task` worker also checks, before its first edit, that the line's symptom or gap is still in the tree. If a landed change removed it, it answers `BLOCKED` and changes nothing.

#### A prose-only fix round is not reviewed again

In `batch-task` and `engine-task` the reviewer starts a FIXES item with `[docs]` when all it asks for is a text change in CHANGELOG.md, README.md or `docs/**/*.md`, and with `[report]` when only the worker's report changes. An item that asks for a pin or test, an evidence run or code gets no tag.

The fix round lands with no new review when both hold:

- every item of the previous list is tagged (`scripts/fixes-docs-only.sh`);
- the fix changed no path outside the prose set, compared with the commit that list was given on.

A list with a `[report]` item counts once the report was rewritten after the filed review: `<worktree>.log/report.md` in `batch-task`, `<worktree>-logs/report.md` in `engine-task`. When every item is `[report]`, the unamended commit passes `work_check` and goes through the same checks.

The deterministic checks still run: `engine-task`'s gate, and in `batch-task` the sync with its `sync_build` and the land's `land_test`. A `human_gate:` or `breaking: true` line still waits.

Anything else keeps today's review: one untagged item, a changed code path, text after the list, or a parent-directed review in `engine-task`. A `batch-task` review file older than the last check counts as none.

`engine-task` decides in `review_route`. `batch-task` decides in `fix_scope`, after `review_scope`. A heir whose `review_scope` routes straight to `review`, or whose reviewer brief drops the tag, reviews every round.

#### An optional recon before the work (`recon`)

A read-only recon reads the tree before the first worker and answers three ways: `proceed`, `premise_failed` or `split`. It is **off** by default: the bundled table declares the stage `recon` with no range, so a line goes from `project_prepare` straight to `work`.

Turn it on in `.claude/workflows/settings.local.yaml` (or `settings.yaml`) with a range for the stage. A line with no `difficulty:` or no row at its difficulty runs no recon.

Add the `recon` rows after the restart that loads the new `batch-task`: a server still on the older template refuses a start with them.

```yaml
model_table:
  batch-task:
    recon:
      1-10: sonnet medium          # a Claude recon, from the threshold up
```

**The threshold.** Enabled, the recon runs from difficulty 4. A row that starts lower still waits for 4. Set the context key `recon_min_difficulty` to move it: pass it in the `context` of the task's `start`, or set it in an heir's `claim`. A value that is not a number is ignored.

A Codex row takes the same form as any stage's (see [A stage on Codex](#a-stage-on-codex-codex-rows)) and runs for a line with `executor: codex`; any other line takes its `fallback`:

```yaml
    recon:
      4-10: { model: codex:gpt-6.2-sol, effort: medium, account: codex-w1, fallback: sonnet medium }
```

**The facts hook.** An executable `.claude/workflows/recon-facts` in the project root.

- It runs in the worktree with three arguments: the task id, the worktree path and the queue file.
- Its stdout becomes `<wt>.log/facts.md`, which the recon reads first. Put in it what a script can collect: the line's text, whether the `touches:` paths exist, their history since the line was added, predecessors and siblings.
- It is the project's own script, and committed settings can turn the recon on, so it meets the consent a project's exec states meet: `wf-trust --check <hook>` must pass (a trusted folder, or an approval below). An untrusted hook is not run; `facts.md` says so and the recon goes on.
- To approve it, run `wf-trust <project>` in a terminal: it lists the hook with its script text beside any workflow files, even when the project has no workflow YAML, and trusts the project on a typed `yes`. In strict trust mode (`WF_TRUST_STRICT`) it approves the hook's own bytes, and an edit asks again; `wf-trust <hook-file>` approves just that file.
- No hook: the recon reads the line itself. A failing hook never stops the task; its exit and stderr close `facts.md`.
- A heir may replace the `recon_facts` state instead.

**What runs.** `recon_route` (exec) → `recon_facts` (exec) → `recon_executor` (exec) → the Claude recon (`recon_spawn`: a `workflow:recon` agent) or the Codex one (`recon_codex` → `batch_codex_mode` → `wf-codex` with `--agent-type workflow:recon`) → `recon_end` (exec) → `recon_next` (exec) → `work`.

- The Codex recon follows the same account chain, limit wait and `codex.on_failure` policy as the other stages. In `claude` mode a failed or limited run takes `batch_codex_recon_claude`, the Claude recon on the row's fallback.
- Either recon delivers a text whose first line is `recon: proceed score: N`, `recon: premise_failed score: N` or `recon: split score: N`, then the sections Facts, Premise, Split advice and Difficulty. The Claude agent writes it to `/tmp/wf-batch-logs/<ID>/recon.md`; the Codex message is filed there.
- `recon_end` reads only that first line, never the agent's answer, and copies the file to `<wt>.log/recon.md`.

**The outcomes.**

| First line | Route |
|---|---|
| `proceed` | `recon_next`, then `work`; the worker's brief says to read `recon.md` first |
| `premise_failed` | `recon_blocked`: the parent |
| `split` | `recon_split`: the parent |
| `proceed` with `score` 9 or more | `recon_split`: a 9-10 must be cut |
| no file, or a first line not in this form | `recon_missing`: the parent |

A driver hands the three parent states back as NEEDS-PARENT and takes no transition. The parent picks `retry` (the recon runs again), `proceed` (a worker takes the line), `close` or `stop`; `recon_missing` offers `skip` for `proceed`. A `recon.md` of an earlier run that said `proceed` with a score under 9 is reused. The recon's `score` is advice: it does not change the line's `difficulty:` or its models.

An heir that replaces `project_prepare` keeps `on_success: recon_route`.

**A heir with its own planner or its own `model_table`.** Every way out of the recon, and the recon being off, goes through `recon_next`, so no route skips what follows it.

- Route the heir's own prepare step to `recon_route`, and replace `recon_next` with `on_success` and `on_error` both set to the planner's state.
- A heir that sets its own `model_table` replaces the bundled one whole, so it must declare `recon: {}` under `stages:` itself. Without it a settings row for `recon` is refused when the task starts (`stage "recon" is not a stage of the workflow's model_table`); with it and no row the recon stays off.
- `recon_next` also repeats the preparation message and the recon's first line, which the next prompt shows as `{{stderr}}`; the heir's planner brief can do the same.
- Tell the planner and the worker to read `<wt>.log/recon.md` first when it exists. The bundled worker briefs say so.

#### The research flow (`research-task`)

The bundled `research-task` answers one `kind: research` line with a report: no code and no land. A project adopts it with a workflow file that extends it:

```yaml
# .claude/workflows/research-task.yaml
name: research-task
extends: research-task
```

Its research lines with no `workflow:` then run that file. A line or header `workflow: research-task` resolves by the usual precedence: the project's own file of that name, as above, when it has one, else the bundled flow.

| Step | What happens |
|---|---|
| `project_prepare` | A worktree detached at the repo's commit, `<repo>/../.wt/<repo-name>/<ID>` |
| `investigate` | A read-only investigator writes `report.md`, the question check first |
| `check` | A script checks the report's sections and asked-for counts; a failure reruns the investigator |
| `verify` | An independent read-only verifier writes `verify.md`: `verdict: OK` or `FIXES`, and `right-question:` |
| fix round | One at most; a second `FIXES` closes the line with the verdict kept |
| `close`, `present` | The line is done, the worktree removed; the driver answers `REPORT task=<ID> see=…present.md` |

- **The report** holds, in order: `## Question check` (`same-question: yes|no`), `## Asks`, the findings, `## For the parent`, and last `## For the user` with `### 1.` to `### 6.`.
- **Files.** `<worktree>.log/` keeps `report.md`, `verify.md`, `check.txt`, `pinned.txt` and `present.md`.
- **Project rules.** `.claude/workflows/research-notes.md`, when it exists, is read first by both agents: how to read and measure here.
- **Heirs.** Replace `project_prepare`, `investigate_brief`, `verify_brief` or `close` and keep their routes.
- **Models.** `model_table` stages `investigate` and `verify`; `execute` is only the fallback of a line without a difficulty.

A Codex form of either stage runs it through `wf-codex` as a read-only agent, with the account chain, limit wait and `codex.on_failure` policy of `batch-task`. A failed run falls back to the Claude agent:

```yaml
# .claude/workflows/settings.local.yaml
codex:
  accounts: { codex-w1: ~/.codex-w1 }
model_table:
  research-task:
    investigate:
      1-10: { model: codex:gpt-6.2-sol, effort: high, account: codex-w1, fallback: opus high }
    verify:
      1-10: { model: codex:gpt-6.2-sol, effort: high, account: codex-w1, fallback: opus high }
```

The rows run as Codex for a line with `executor: codex`. A heir under another name keys its settings by that name.

#### An account chain

A Codex row's `account`, and `codex.default_account`, may be an ordered list: `["codex-w1", "codex-main"]`. A single name stays valid. Every name must be one `codex.accounts` maps; the error names the missing one.

- `account_<stage>` names the first configured entry and `accounts_<stage>` holds the chain. The pool grants the first free, eligible account in chain order. If all eligible accounts are busy, it grants whichever frees first ([`batch-task` under `claude`](#when-a-codex-run-fails) does not wait). A usage-limit answer removes that account from the current call.
- A `codex:<account>` lease allows one worker per account for the entire run, including waits for pooled commands. The supervisor publishes the actual account, model, effort and `account_reason` in the result file so the workflow can recover the pair if the launcher dies. A lease timeout preserves the last launched pair. With no launch, those fields are null.
- Limits apply only to the current stage attempt. Queue admission and later stages use their ordinary rules. In `claude` mode, when all compatible entries answer with limits, the affected stage uses its `claude_fallback: true` state. The next stage considers the full chain again.

Codex CLI 0.179.0 locks credential updates across processes. The OAuth exchange occurs
before the write lock and uses a process-local refresh guard, so two workers can try
to refresh the same saved login at once. The shared `models_cache.json` is written in
place. Use a distinct account name and Codex home for each independently signed-in
account in the chain. [Auth manager][codex-auth-manager] · [Auth storage][codex-auth-storage]
· [Model cache][codex-model-cache]

Fresh runs write separate rollouts. The launcher uses the thread ID from each run's
JSON events to find its rollout and report usage and rate windows for the account it
selected. Rate windows are shared by the account, while the launcher tracks limit
answers for the current stage attempt.

[codex-auth-manager]: https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/login/src/auth/manager.rs
[codex-auth-storage]: https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/login/src/auth/storage.rs
[codex-model-cache]: https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/models-manager/src/cache.rs

`engine-task` allows three review fix rounds and four review visits; a fourth FIXES blocks for the parent.
The model escalation moves to the third fix round. Gate fixes have a separate budget.

#### Parent-directed Codex fixes

When `engine-task` is blocked after review FIXES or a red gate, the parent can send the driver
`parent_fix` followed by the fix brief. The driver takes `parent_fix` with the brief verbatim in
`set.parent_fix_brief` in the same call. Empty or whitespace-only briefs are refused.

The route uses the configured Codex fix chain, including its limit waits, retries and restart recovery.
After the worktree check and a green gate, the exact tip goes through the parent-directed review path.
Each accepted fix starts a fresh four-visit parent review budget.
Each task gets two parent fix rounds. Further requests return to `blocked` with the reason.

In `engine-task` the brief is also a ruling. `parent_fix` appends it to `<worktree>-logs/decisions.md` as
`decision: <brief>` and `why: parent`. Every reviewer brief (Claude and Codex, review and verify-only) says
that a ruling there binds the verdict: an item it settles is not listed again.

A file holding `no parent rulings`, or no file, is no finding; the review routes publish that line when
the file is absent. A `parent_edited` that settles a review item passes `set.parent_ruling`, which is
appended after the precheck passes.

In `batch-task`, use the same `parent_fix` transition and `set.parent_fix_brief` from
`blocked`. The selected fix or execute row must be on Codex. The branch must change and
pass `work_check`, `sync` and the queue's `sync_build` if configured. Review starts fresh
on the synced tip. Each task gets two parent fixes, each with a fresh three-visit review budget.

Heirs that keep the bundled route also require a brief on each call. The bundled
`parent_fix` action copies the brief to `fix_cause` and clears `parent_fix_brief`.
Custom repair actions can consume a brief stored before the transition.

#### When every account is limited

Set `codex.on_failure` to `claude` (default) or `wait` in the project settings. `codex.when_all_limited` is an alias for the same policy. If a file sets both, `on_failure` wins. A setting in the local file overrides either spelling in the shared file.

- In `wait` mode, exit 76 requires a usage-limit answer from every entry during this attempt. The result carries `limit_answers` (account, reason and reported reset) and `limit.resets_at` (the earliest reported reset, if any). An incompatible entry or another failure can exhaust the chain and block the stage.
- `engine-task` carries the earliest reported reset in `codex_retry_at`. If every account reports a reset, it sleeps until that time. If any account omits its reset, it probes the chain every 30 minutes. `wf-codex --probe-until ISO` caps the probe at a reported reset, so that reset or a successful probe retries the stage with the full chain.
- The active wait appears in the plan pane, dashboard, `sessions` and `status` as `codex limit wait: <stage> — <accounts and resets>; retry <time>`. The line says when an account omitted its reset and disappears when the stage runs again.
- When a reported reset is more than an hour away, the engine records a `CODEX-WAIT` hand-back for the parent once per wait. The task keeps running and needs no answer.
- To retry immediately, set `parent_answer` to `retry` on the waiting task session with `context_set`. The engine stops that session's sleeper and retries the configured chain through the wait's success route, without spending a fix round. Outside a limit wait, `retry` is a plain answer where the state has a `retry` transition, and is refused elsewhere. Ending the session also stops its sleeper.
- On upgrade, the engine retires legacy sleepers and preserves the pending action during replacement.
  Recovery can retry the stage if the server stops during that handoff.

#### When a Codex run fails

In `claude` mode, the whole chain keeps its three-hour stage deadline. In `wait` mode each attempt has up to three hours for the account lock and three hours to run. In `wait` mode, all opted-in stages stay on Codex and the driver reports `NEEDS-PARENT` if a stage blocks.

- In `claude` mode, a `batch-task` stage (recon, execute, fix, review, review verify) does not wait for a busy account. With none free at once it passes `--wait-timeout 1`, `wf-codex` exits 75, and the stage takes the route of a failed run: its Claude fallback row does the work. `wait` mode still waits.
- The CLI checks the entire account mapping before launch. A missing chain, unknown account or refused home blocks the first affected stage with the configuration error.
- In `wait` mode and for configured band chains, the CLI skips an account if its readable `models_cache.json` excludes that entry's model or Codex rejects it as unavailable. A successful stage with a usable final message keeps its verdict after a recoverable model diagnostic. The engine-task run log names each skipped account and reason.
- Crashes, timeouts and unusable final messages get up to two attempts per account. A lease timeout uses one attempt for every eligible account. The stage retries with the accounts that have attempts left. Exhaustion blocks with the errors.
- `wf-codex --failure-mode --cwd DIR` prints the policy. `--limit-mode` is an alias. With `--model claude:<model>` it prints `wait`. Read it from `{{project_root}}` before entering a Claude fallback. Use `recheck_on_resume: true` on that decision so a restored exit code triggers a fresh policy check. The `engine-task` states give the full example.

#### Which stages ran where

`status` prints `CODEX STAGES: on Codex: <stages>; ON CLAUDE: <stages> (executor_fallback: <why>)` for a task that opted in. The engine records, per stage, each executor a state that spawns it ran on (`stages_executors`), so a stage that ran on Codex and then on its Claude rerun is in both lists. With `executor_fallback` set the line says `ON CLAUDE` whatever was recorded, since every later run is Claude.

For the latest completed `engine-task` launch, `codex_ran_stage`, `codex_ran_account` and `codex_ran_model` identify the stage and the CLI's actual choice. The `codex-runs-<session>.txt` summary records `stage model@account tokens=… exit=…` for each launch. Configured band launches also log individual attempts, including the model and effort.

#### The engine's default Codex rows

A task that opted in (`executor: codex`) whose workflow's table has no Codex row of its own gets the engine's default Codex rows laid over EVERY stage of its table, so a workflow needs no Codex rows to run on Codex.

| Difficulty | Model |
|------------|-------|
| 1 to 3 | `codex:gpt-6.1-terra`, effort `high` |
| 4 to 6 | `codex:gpt-6.2-sol`, effort `high` |
| 7 to 10 | `codex:gpt-6.2-astra`, effort `high` |

- The defaults apply to every named stage and preserve its gaps. A `review_class` entry can choose a review model in `claude` mode.
- Drivers and the dispatcher are not stages of a `model_table` and stay Claude.
- The table's own row for each band is the row's `fallback`, so a stage that falls back, or a task that did not opt in, runs exactly the Claude rows it ran before.
- In `claude` mode a table with any Codex row of its own gets no default.
- The built-in rows use `codex.default_account` (a name or an [account chain](#an-account-chain)), else the only account `codex.accounts` maps. Set `codex.default_bands` to replace the built-in choices with a chain of account/model pairs for each band. Set `codex.stage_bands` for stages that need their own chains.
- In `claude` mode without an account, the stages use the Claude rows and the model history records the reason. In `wait` mode the stage retains its Codex model so the launcher can report the missing account.
- In `claude` mode the order is the workflow table, eligible default Codex rows, then the shared and local settings rows. In `wait` mode the engine applies the defaults after settings overrides and fills every Claude band, preserving explicit Codex rows.

#### Local settings and model rows

`.claude/workflows/settings.yaml` holds the shared settings. Keep personal model choices and
machine paths such as `codex.accounts` in the git-ignored `settings.local.yaml` beside it.
The global workflow directory accepts both filenames as workflows.

- Each file has the same strict schema. The local layer merges objects key by key and replaces
  scalars and arrays. Each parsed range table is replaced as a unit.
- `model_table` is keyed by workflow name, then stage. A settings range map replaces all ranges of
  a stage declared in the workflow YAML, including its gaps. The local map wins for that stage.
- `escalate` and `review` stay the workflow's. A workflow the file does not name is untouched.
- The loader checks the resolved YAML alone in every tier. A project file that fails validation gives way to a valid same-name workflow in a lower tier.
- At session start the engine checks the starting project’s override. An undeclared stage, a gap in execute or fix, or a newly skippable state without `on_skip` refuses that start. The error names the settings file, workflow and stage.
- A stage that only the plugin's template on disk declares is refused with `restart Claude Code to load the new <workflow> template`: the server still runs the older one.
- A settings error never fails a running session's call. The session keeps the table it last ran under, and the next reply carries one `WARNING:` line with the file and the fix. After a restart it applies the rows its table can take.
- Run `wf-validate <file.yaml>` for the YAML check, or `wf-validate --project <dir> <file.yaml>` to check that project’s settings as well.

```yaml
codex:
  accounts:
    codex-w1: ~/.codex-w1
model_table:
  batch-task:
    review:
      1-10:
        model: codex:gpt-6.1-terra
        effort: high
        account: codex-w1
        fallback: opus high
```

**Default Codex bands.** Set `codex.default_bands` in either settings layer. Use ascending,
non-overlapping `N-M` or singleton `N` keys that cover all of 1–10.

- `<model> <effort>` uses the account or ordered account list in `codex.default_account`.
- `{ model, effort, account }` sets one choice for a named account or ordered list of accounts.
- An ordered list of `{ account, model, effort }` entries lets each account choose its own model
  and effort. In a list entry, effort defaults to `high`. Both object forms accept an optional
  `service_tier` ID from the account cache.

Each account appears once per chain and must be mapped in the merged `codex.accounts`.
The engine warns if a readable `models_cache.json` lacks the configured model.

```yaml
codex:
  accounts:
    codex-w1: ~/.codex-w1
    codex-w2: ~/.codex-w2
  default_account: [codex-w1, codex-w2]
  default_bands:
    1-4: gpt-6.1-terra high
    5-6: gpt-6.2-sol high
    7-10: { model: gpt-6.2-astra, effort: xhigh, account: [codex-w1, codex-w2] }
```

Each band applies wherever the engine supplies a default Codex row. On a limit or model rejection,
the stage tries the next account with its configured model, effort and optional service tier. Without `default_bands`,
`default_account` keeps using the built-in models.

**Per-stage Codex bands.** Add `stage_bands` alongside `default_bands` under `codex`. Each stage uses the same band and account rules. Stages without an override use `default_bands` or the built-in choices. A name must belong to a loaded model table.

The local layer can replace one stage's bands while keeping the others.

```yaml
codex:
  stage_bands:
    review_verify:
      1-10:
        - { account: codex-w2, model: gpt-6.2-sol, effort: high }
        - { account: codex-w1, model: gpt-6.1-terra, effort: medium }
```

The selected chain goes into `codex_account_chain_<stage>`.

To switch a stage back to Claude, replace its rows with Claude rows, or delete the stage from the file. With no local file nothing changes. The file is read when a session resolves its table, so a running session sees an edit at its next write.

**Migration.** Run `wf-validate --convert-model-table <file>...` on each existing
`.claude/workflows/settings.json` and `settings.local.json` before restarting. The converter
writes the matching YAML files, removes the JSON sources and reports both paths. Session start
refuses either legacy file. A `wf-run` command invocation exits 64 when either file exists.

**Running the stage: `wf-codex`.** A workflow routes a stage whose model starts with `codex:` to an exec instead of the Agent spawn:

```bash
"$WF_PLUGIN_ROOT/scripts/wf-codex" --account "$ACCOUNT" --model "$MODEL" --effort "$EFFORT" \
  --cwd "$WT" [--add-dir DIR]… [--agent-type TYPE] [--last-message FILE] [--image ABS_PATH]… --prompt "$BRIEF"     # or --prompt-file FILE
```

A `claude:<model>` goes the same way to [a second Claude account](#a-stage-on-a-second-claude-account-account-on-a-claude-row). It takes one `--account`, no `--chain` and no `--image`; `--add-dir` grants it nothing, and `--resume ID` goes on with one of its conversations. The rest of this list is about Codex.

- The brief is the Claude worker's own: Codex drives the worker's session through the engine's MCP server (`wf`), which `wf-codex` configures for it.
- If `codex_account_chain_<stage>` (or execute's `codex_account_chain`) is present, pass it as `--chain "$CHAIN"` in place of `--account`, `--model` and `--effort`.
  Configured bands use a JSON array. A tiered explicit row wraps its entries in
  `{"explicit_row":[...]}` to preserve the same launch policy as `--account`.
- That server acts for the Claude Code process that runs the exec (`WF_OWNER_PID`, in every exec's env), so the worker's calls own the session as a Claude worker's do. It runs no dashboard, watchdog or reaper of its own.
- The server's environment is the exec's own, so a gate run through it sees what a Claude-run gate sees, a project's own switches included: every variable of the launching env is handed over by name (`env_vars`, no value in argv), except `WF_THREADS` and `WF_AGENT_TYPE` (one launch's, not the server's) and `CODEX_HOME`.
- The server's tools run with no approval prompt (`default_tools_approval_mode="approve"`), so a worker's `queue_edit` or `modify` is not refused under `approval_policy=never`.
- Codex runs in the `workspace-write` sandbox in `--cwd`, network on, no approvals. The writable roots add the git dir and the common dir (a commit writes there), the pool dir and each `--add-dir`.
- The run holds one pool lock `codex:<account>` for the whole launch. `status`, `pool_status` and the pane’s Pool tab show the active account and selection reason. `--wait-timeout SEC` bounds the wait for any eligible account.
- stdout is Codex's total tokens for the thread (digits). The usage line on stderr records the tier
  passed, token totals and each rate window's use and reset. `--result FILE` writes the same as JSON,
  with `executor: codex`. `status` lists configured tier IDs by stage and account.
- A configured tier passes through as `-c service_tier="<id>"`. The launcher warns when the selected
  account cache cannot confirm the tier for the model. It still passes the configured tier because
  the cache may be stale. In `claude` mode this includes explicit rows whose models are missing
  from a readable cache.
- `--last-message FILE` has Codex write its final message there (`codex exec -o`): the answer of a stage with no session of its own to read it from.
- `--image ABS_PATH` (repeatable) hands Codex an image with the prompt (`codex exec --image`). Each path must be absolute and name an existing file, else `wf-codex` exits 2 naming the flag: Codex itself ignores a missing image without an error.
- With `--last-message FILE` in `wait` mode, a blank answer fails the attempt. Use `--expect-verdict repro|review` to require the corresponding stage verdict as well.
- Use `--attempt-timeout SEC` to bound each leased attempt. In `wait` mode the default is 10,800 seconds per attempt.
- Exit 76 reports the usage limit. A child exit of 76 without a usage-limit diagnostic becomes exit 77. Other child exits are preserved in `claude` mode. In `wait` mode, exit 77 means the chain had no usable result and stderr records why.

On upgrade, `engine-task` retries the configured chain for any legacy wait. After a server restart, the first `status` call can show a current Codex wait while the engine recovers it.

**The usage limit.** Codex's own records give the reset: the rate window it names as reached, else every window at 100%. When those records are absent, `wf-codex` also reads Codex's local dated `try again at Mon Dth, YYYY h:mm AM|PM` diagnostic. Nothing is guessed.

- On exit 76, stdout lists the limit reasons. The optional result file carries structured answers from the same run. Each answer includes a reset when Codex supplies one.

**Claude fallback wiring** for an execute stage in `claude` mode. For `wait` mode, use the policy check and blocked route described above.

```yaml
  execute_route:                       # entered where the Agent spawn was
    type: exec
    command: 'case "$MODEL" in codex:*) exit 10;; esac'
    env: { MODEL: "{{context.model_execute}}" }
    timeout: 5000
    cases: { "10": execute_codex }
    default: execute_spawn              # the Agent spawn, unchanged
  execute_codex:
    type: exec
    command: '"$WF_PLUGIN_ROOT/scripts/wf-codex" --account "$A" --model "$M" --effort "$E" --cwd "$WT" --prompt "$BRIEF"'
    env: { A: "{{context.accounts_execute}}", M: "{{context.model_execute}}", E: "{{context.effort_execute}}", WT: "{{context.wt}}", BRIEF: "<the Agent prompt>" }
    timeout: 10800000
    context_set: { codex_run_out: "{{stdout}}", executor_worker: "{{context.model_execute}}@{{context.account_execute}}" }
    cases: { "0": worker_end, "76": execute_limited }
    default: worker_end                 # a failed run: the worker session's own outcome routes
  execute_limited:
    type: exec
    command: 'printf "%s\n" "$LIMIT"'
    env: { LIMIT: "{{stdout}}" }
    timeout: 10000
    context_set: { codex_fell_back: "{{stdout}}" }
    on_success: execute_claude
    on_error: execute_claude
  execute_claude:
    claude_fallback: true
    prompt: "Run the stage on {{context.model_execute}} at {{context.effort_execute}}."
```

- On success, `codex_run_out` is Codex’s token total. On exit 76, `execute_limited` reads the limit reasons directly from the preceding exec’s `stdout`. Use `--result` when you also need the actual launched account and model.
- On `engine-task`, a Codex fix round runs `wf-codex` again with the `fix` row, including after a rebase conflict. A Claude rerun of that round uses the `fix` row's Claude fallback.
- On `engine-task`, Codex workers run static checks and focused tests before committing. The host then runs the full leased check and returns any failure to the fix round.

**The gates hold for Codex.** `wf-codex` points Codex's `hooks.PreToolUse` at `hooks/codex-gate.mjs`. Codex sends Claude Code's payload shape with its own tools:

| Codex call | Gates it meets |
| --- | --- |
| `Bash` | pool (deny, `wf-run` rewrite), read-only, tool read, trust-write, knowledge-write, queue-write |
| `apply_patch` | each added, updated, deleted or moved file as a Claude `Write` / `Edit`: read-only, trust-write, knowledge-write, queue-write |

What Codex cannot hold the same way:

- An `ask` (trust-write, knowledge-write `ask`) has no human in `codex exec`: it is a deny.
- A rewrite needs an explicit allow in Codex, so every rewrite carries one.
- The agent cap counts Claude agents only.
- Inside Codex's sandbox `wf-run` may be unable to read the boot time and attach its command group to the lease.
- On the host, `wf-codex` uses a Node supervisor with Koffi bindings to the host process APIs. Linux reparents orphans to it. On macOS it starts a separate process responsibility lineage that survives intermediate parents exiting.
- The supervisor relays SIGINT, SIGTERM and SIGHUP to Codex, sends SIGKILL if Codex is still running after one second, and returns its exit status after cleanup. On macOS, cleanup requires two empty process scans and a closing snapshot with no new PIDs.
- The pool records the attempt before launch and reaps marked processes in other groups after launcher death. The supervisor records native cleanup as pending before it starts Codex and clears that record after a successful sweep. While native cleanup is unconfirmed, the account stays locked even when the marker scan is empty.
- MCP calls (`wf`) meet no gate, as in Claude Code.

#### A shadow look at screenshots (`wf-codex judge`)

Codex judges screenshots against a brief and never routes. The workflow records its answer next to the tester's own verdict and goes to the same next state whatever the answer says.

```bash
"$WF_PLUGIN_ROOT/scripts/wf-codex" judge --images /abs/a.png,/abs/b.png --brief brief.txt --out verdict.txt \
  [--account NAME[,NAME…]] [--model codex:<id> --effort LEVEL] [--wait-timeout SEC] [--attempt-timeout SEC] \
  [--context SESSION:KEY]
```

- The first line of `--out` is `MATCH` or `MISMATCH`, then the reasons. In any other case it is one line `SKIPPED: <reason>`: every account at its usage limit, a failed Codex run, an unreadable brief, a missing image, no account, or an answer that opens with neither word.
- The exit is 0 whenever the file is written, so a shadow never blocks the task. It exits 2 only for a usage error or when `--out` cannot be written.
- It never waits on a limit, and ignores `codex.on_failure: wait`: one attempt per account, in chain order. Waiting for a busy account stops after `--wait-timeout` (600 s), and Codex after `--attempt-timeout` (900 s).
- The accounts are `--account`, else `codex.default_account`, else the one mapped account, each under its pool lease as for any run. The model is `--model` and `--effort`, else the built-in row for difficulty 4.
- Codex runs as a stage does (sandbox, `CODEX_HOME`, gates), with the brief as the whole prompt and no stage preamble. Measured on a PNG of a red rectangle, a blue circle and one line of text: `--image`, and a path named in the prompt that Codex opens with its `view_image` tool, both gave an exact description.

A look takes minutes and routes nothing, so the state runs it [detached](/action-states#detached-exec-—-detach): the task moves on at once, and the verdict reaches `context.look_codex` by itself.

```yaml
  look_shadow:                          # next to the tester's verdict; same next state on any answer
    type: exec
    command: '"$WF_PLUGIN_ROOT/scripts/wf-codex" judge --images "$SHOTS" --brief "$BRIEF" --out "$OUT" >/dev/null 2>&1; head -n 1 "$OUT" 2>/dev/null; true'
    env: { SHOTS: "{{context.look_shots}}", BRIEF: "{{context.look_brief}}", OUT: "{{context.look_dir}}/codex-verdict.txt" }
    detach: { result_key: look_codex }
    timeout: 3600000
    on_success: look_next
    on_error: look_next
```

- `look_codex` is empty while Codex judges, then the verdict line; `look_codex_exit` is the exit code. A state that reads it early must allow for the empty value.
- Do not `context_set` either key on that state: it is a load error.
- A caller that starts `judge` outside a detached state passes `--context <session>:<key>`. `judge` then writes the verdict line under `<key>` and `0` under `<key>_exit` itself. A session it cannot write is one stderr line, never a failed look.

#### The bundled `batch-task` table

The bundled `batch-task` declares a stage-aware table (values calibrated on one project; see its file):

- the first worker takes the `execute` row, a fix round's worker the `fix` row (`model_fix` / `effort_fix`);
- the round-1 review takes the `review` row and a review from round 2 on the `review_verify` row;
- it escalates `execute` and `fix` on the third `work` (the second fix round: the driver then spawns a fresh worker on the new model instead of messaging the old one);
- the `recon` stage has no range, so the [optional recon](#an-optional-recon-before-the-work-recon) is off until a project's settings give it one;
- a `light` diff's review takes sonnet/medium, overriding the review stage; there is no `code` entry, so any other class keeps the stage's row;
- a line without `difficulty:` keeps its `model:` / `effort:` columns.

The driver writes the agents' tokens to `tokens_worker` / `tokens_review`; the ledger keeps them with the difficulty, model, effort and per-stage rows, so the table is tuned from data.

#### Resume or respawn (`resume:`)

A step that wakes an agent it already ran (a fix round's worker) can let the engine choose between `SendMessage` to that agent and a fresh spawn with a handoff brief. The agent's idle time and context decide, not the driver.

```yaml
resume:                     # workflow level
  agent: worker_agent       # context key holding the agent's id
  tokens: tokens_worker     # optional: context key read when the transcript has no readable turn
  idle_minutes: 60          # optional, default 60: the prompt cache's life
  context_tokens: 50000     # optional, default 50000
  model: "{{context.model_fix}}"     # optional templates for the spawn
  effort: "{{context.effort_fix}}"
  after_respawn: "link_agent it to {{context.worker_session}}."   # optional
states:
  fix:
    resume:                 # state level
      message: "the cause: {{context.review_text}}"   # sent when resumed
      brief: "a fix round of a previous worker's branch: …"   # prompt of a fresh agent
      # never_respawn: true   # instead of a brief: always resume this step
    prompt: "{{resume}}"
    revisit_prompt: "{{resume}}"
```

- The engine decides when a state with `resume:` is entered, and renders `{{resume}}` as ONE instruction: `RESUME (...): SendMessage <agent> with: <message>` or `RESPAWN (...): do NOT SendMessage ...`, never both.
- A revisit shows `revisit_prompt`, not the prompt: a `resume:` state needs `{{resume}}` in both (or `full_on_revisit: true`), else the load fails.
- Resume when the agent's transcript changed less than `idle_minutes` ago (warm), however large its context.
- A cold agent is resumed when its context is at most `context_tokens`, and respawned above it.
- A `never_respawn` step always resumes. An unreadable transcript counts as unknown idle or context: resume.
- Context is the transcript's last turn, else the `tokens` key. `status` lists `RESUME CHOICE` with the agent, the idle minutes, the context and the reason.
- The choice is recorded on entering the state, including a sub-workflow's initial state and a workflow's first state.
- A workflow with `resume:` and no step, a step without a workflow `resume:`, and a step with neither `brief` nor `never_respawn` fail the load. A heir inherits `resume:` unless it sets its own whole.

#### The task's driver (`driver:`)

A task workflow may name the cheap agent that runs its session for the dispatcher, so the dispatcher's own (long, expensive) context spends a few calls per task instead of every transition:

```yaml
driver:
  model: haiku
  effort: medium
  prompt_ref: task-driver      # a bare name = shipped templates/drivers/<name>.md; else a path
                               # (absolute, ~/…, or relative to the session's cwd)
  agent_type: workflow:driver  # optional: the Agent call's subagent_type (this is the default)
```

**`start` of a driver workflow**

- `start` of a session of such a workflow ends its answer with a DRIVER block:
  - the exact Agent call: model, effort, `run_in_background: true`, `subagent_type` = `driver.agent_type` (default `workflow:driver`: the plugin's `agents/driver.md`, with the workflow tools `start` / `status` / `transition` / `context_set` / `link_agent` / `queue_mark` / `queue_edit` plus Agent / SendMessage / Read only, so a dispatcher that copies the block gets a driver that cannot edit code);
  - the prompt filled with the session id, `context.task`, `context.queue_file` — the session's own, else its parent's — and the instructions' path;
  - then the `link_agent` to make.
- A missing instructions file is named there as a WARNING; a bare name that is no shipped driver fails the load. A heir inherits `driver:` unless it sets its own whole.
- `start({ …, context: { task, queue_file, difficulty } })` starts the session with those context keys. The dispatcher includes `executor` when admission supplies it. The model table uses `difficulty` from 1 to 10. The engine reserves `cwd`, `claude_code_pid`, `claude_code_pid_start`, `project` and `project_root`.
- With `task` and `queue_file`, `start` reads that line and creates no session when it does not match the call:
  - `cwd` is not the line's repo (`repo:`, else the queue's project) or a worktree of it: the answer names the `cwd` to pass. A repo outside any git checkout is not compared;
  - the workflow is not the line's (`workflow:`, else the header's, else the research default, else the dispatcher's `task_workflow`): the answer names it. To run another, `queue_edit` the line first;
  - the line's `repo:` or `workflow:` does not resolve.

  A start with no `task`, or with a task the queue does not hold, is not checked.
- `start({ …, reply: "id" })` answers `SESSION: <id> @ <state>` and no prompt (`NOTE:` lines, when due, come before it; a `driver:` workflow's DRIVER block still follows).
  - The state's prompt and the workflow rules are left out, for a parent that starts a child only to hand its id on; the child's own agent reads the prompt with `status`.
  - Without `reply` the answer is the full prompt as before. Only the value `id` exists.
- A global or project file that still calls the entry workflow [`master`](/workflow-yaml) is named, with the edits to make, in a `NOTE:` of one `start` or `list` reply per server.
- `start` of a name that two files of one directory define refuses, naming both paths.

**The shipped prompts and the driver's rules**

- The shipped worker, recon and reviewer prompts (`batch-task`, and `engine-task` here) make an agent WAIT in the foreground and never end a turn with live work.
  - A sub-agent's Agent tool has no `run_in_background` and every spawn is asynchronous, so the spawn texts no longer say it.
  - A command the agent waits for runs in a foreground Bash call with the longest timeout (600000).
  - One that may outlast a call (the check behind a pool lease) is started detached with a done-marker, `nohup sh -c '<cmd>; echo $? > <logs dir>/L.done' > <logs dir>/L.log 2>&1 & echo $! > <logs dir>/L.pid`, where `<logs dir>` is the task's logs directory as an absolute path.
    - The three files go by absolute path because the shell's cwd does not persist across calls: Claude Code resets it to the project root after a call that `cd`s outside the working directories, so a relative `L.*` would land in the user's project. A `cd` is chained with `&&`.
    - It is then awaited in a chain of foreground calls of `until [ -s <logs dir>/L.done ] || ! kill -0 "$(cat <logs dir>/L.pid)" 2>/dev/null || [ $i -ge 540 ]; do sleep 1; i=$((i+1)); done` (it ends on the marker, the process's death or a timeout, never on `sleep` alone), re-issued until `<logs dir>/L.done` exists.
  - The agent never starts a Monitor for a command it waits for. When the harness moves a foreground call to the background at its timeout, it TaskStops it, or waits on it in foreground calls, before any end of turn.
  - The agent never ends a turn while something it started is alive, mid-run as well as at its last line (the harness notifies its parent for each such stop, and the stop makes a notification-only wake of the main conversation).
  - A read-only type (`workflow:reviewer`, `workflow:recon`) cannot detach or loop: the read-only gate refuses a redirect, `$( )` and `sleep`. Its brief gives only foreground calls with timeout 600000; a command that would outlast one call is not run and is named in the verdict as unverified.
  - After it has delivered its last line, the agent answers ONLY a harness `[handback-send-enforce]` prompt with the plain-text line `DELIVERED <task>` (never SendMessage to main, never the report again); a `Driver ping` that asks for its line gets the line.
- Every other shipped spawn text says the same one thing (the `coding`, `bug-fix`, `debugging`, `explore`, `batch`, `code-review`, `testing` and `subagent` templates, the preambles they hand to the agents they spawn, and the three driver texts): never end a turn with a live background shell of your own; wait for a long command in ONE foreground call (Bash timeout up to its maximum); a call the harness moved to the background is awaited or stopped before the turn ends.
  - No bundled template, driver text or agent type tells an agent to pass `run_in_background` or to background a command any more (the old "background ONLY for never-exiting processes" sentence is gone); a gating spawn is said to be a foreground spawn. The spawn blocks the engine renders for a driver or dispatcher (`start`) still pass `run_in_background: true`: they are main's own calls.
  - A driver's own SendMessage can move a worker's waiting foreground call to the background (the harness does it for a call running over a minute when a message arrives), which is why a driver probes once per wait.
- The `task-driver` (and `agents/driver.md`) omits `run_in_background` on a spawn. `DELIVERED <task>` from an agent whose line it holds is no report; from one whose line it has not received, it gets ONE "repeat your one line". A notice that the agent waits on its own background work (a broken brief, not a normal state) gets the WAITING line only, never a ping: a scratch agent pinged on it stopped again with the same notice.
- It probes a WAITING agent once on a later wake (an enforce prompt, a parent message) that comes after the agent's hand-back and before its notification, never on the hand-back turn itself; the driver has no clock.
- The shipped `task-driver` instructions (a message after its last line means P still holds the step: `status` on P once and continue):
  - one `status` at the start; after that every transition reply is the next prompt;
  - spawn the prompts' agents exactly as written and wait for their notification;
  - hand back with one line `NEEDS-PARENT task=… session=… reason=… see=<file>` on:
    - a REJECT;
    - a FIXES with `design=yes` whose decider answered `ESCALATE`: the driver first spawns a fresh opus decider that reads review/handoff/report, the task line and the memory index named by context key `memory_index` (optional: the dispatcher `context_set`s it and passes it into each task start beside `queue_file`), appends `decisions.md` in `<wt>.log` and answers `DECIDED file=…`;
    - the round cap, which the session sets: the engine routed to `reject` or `blocked`, or the state's prompt says the cap is reached (a FIXES verdict whose prompt runs a fix round is fixed, whatever its count);
    - a BLOCKED worker;
    - a failed land;
    - any open choice;
  - finish with `LANDED <sha> task=… tokens worker=… review=… rounds=… lessons=filed N, triage M` (the `lessons_file` step's line, verbatim; `lessons=not run` when it has none) or `CLOSED … lessons=<phrase (file)>; …|none` (up to two follow-ups COPIED, not judged, from the agents' files); a decided choice appends ` decided=<file>` for the dispatcher to audit;
  - copy a worker's or reviewer's lesson records verbatim into the `set` of the transition that follows its answer (see "Lesson records").

**Agents' output files**

- Agents' outputs are files. In bundled `batch-task` the worker writes `report.md` (and `handoff.md` when it stops unfinished) in the task's log dir `<worktree>.log` (beside the worktree, kept after cleanup).
- The reviewer is spawned as `workflow:reviewer`. Its Write tool is limited to a `<task>.log` / `<task>-logs` directory in scratch space, which the log dir beside the repo is not, so its `review.md` is `/tmp/wf-batch-logs/<ID>/review.md`, and it ends with a `SubagentHandback` call instead of following a session.
- Each answers with ONE line naming its file (`DONE <sha> report=…`, `BLOCKED …`, `VERDICT MERGE|FIXES|REJECT … review=… design=yes|no`). A fix round sends that line plus "read `<file>` whole", never the text.
- The spawn prompts also say once that a transition reply IS the next prompt — never `status` after it.
- The files hold named sections the driver copies as `lessons`:
  - `report.md` / `handoff.md`: `## Follow-up not done`, `## Tool defect found`, `## Open`;
  - `review.md`: `## Follow-up lines`, `## Notes (non-blocking)`;
  - a fix round or a later review carries the previous file's items forward.
- Bundled `batch` `collect` turns each prose lesson of a `CLOSED` line into a queue line, a placement by the `knowledge-placement` skill or nothing; a `LANDED` line's records are filed by the script (see "Lesson records").
- Records (`lessons=<JSON>` on an answer line) are the other lesson channel, below; the sections above are the prose a `CLOSED` line still copies.
- The rendered call is also kept in P's context as `driver_call`: after a restart or compaction `status({session_id: P, key: "driver_call"})` re-spawns the driver (bundled `batch` `collect` says so).

**Lesson records**

A landed task's lessons are filed by a script, not read by the dispatcher on every land.

- The worker and the reviewer of `batch-task` (and of the engine's own `engine-task`) may end their answer with records. In `batch-task` the one-line answer gains ` lessons=<one-line JSON>`. In `engine-task` the final message gains a line `LESSONS: <JSON>` (the reviewer's goes just before the verdict line). The shape is `{"lessons":[{"id","kind","dest","touches","repro","text"}]}`; `dest` is optional.
- The driver copies each JSON verbatim into the `set` of the transition that follows the answer: `lessons` on the worker's `check`, `review_lessons` on the review's verdict transition. A round that sends records replaces the key; one that sends none leaves it.
- With a Codex worker or reviewer of `batch-task` or `engine-task` an exec reads the `LESSONS:` line of its last message instead. It keeps only a payload that starts with `{`: a placeholder (`none`, `n/a`, `-`) or an empty one is no record.
- After the land, the `lessons_file` exec (between `mark_done` and `cleanup`, `station: false`) writes the two keys to `<queue dir>/../backups/slice-logs/<ID>/lessons.json` and `review-lessons.json`, then runs `wf-queue <queue> --lessons <ID> --records <both>`. The context keys are the truth: the files are rewritten from them each run.
- What each `kind` becomes:
  - `unverified`: a `backlog` line, priority `low`;
  - `arm-rot-on-base`: a `pending` line, priority `high`, difficulty 4;
  - `reproduced-on-real-tree`, `loss`, `process`: a row of the triage file.
- `dest` (optional) is where the writer judged the lesson belongs: `tool|workflow|skill|instructions|docs|decision|memory`, the rows of the `knowledge-placement` table (`decision` is the user's calls). `kind` still drives filing; `dest` is only recorded, as `dest=<word>` in the triage row. A record filed as a line carries none. The writers' spec glosses each word, so a worker never loads the table.
- A filed line carries the `repo:` and `workflow:` of the task it came from. The `touches` are checked against that same repo: the origin line's `repo:`, and `--repo` only when the origin line is gone from the queue (with an origin line `--repo` changes neither the check nor the filed `repo:`). Its text is the record's text and a `Repro:` line.
- A record the script cannot file is never an error: it becomes a triage row that names the reason. The reasons:
  - a `kind` that is none of the five, or a `dest` that is none of the seven words (the row names the reason and carries no `dest=`); an `id` outside `[A-Za-z0-9._-]+`; an empty `text` or `repro`;
  - `touches` empty, over 8 entries, a glob, a `..` or absolute path, a directory, or a file the task's repo lacks and that is not marked `path (new)` (the check runs against that repo);
  - an id a queue line or the archive already holds;
  - a duplicate of an open line: the same brief of 30+ characters, or the same files and a shared backticked name;
  - a refusal of the queue itself, such as a workflow name it rejects.
- The triage file is the flag `--triage`, else the header key `lessons_triage:` (relative = beside the queue), else `<queue dir>/../backups/slice-logs/lessons-triage.txt`. It holds a block `== <ID>` per task, one row per record: `id [kind] reason :: text :: repro :: touches`, with ` dest=<word>` after the `[kind]` when the record had a valid `dest`.
  - The dispatcher reads it in a batch, every `lessons_every` lands and before a curator run, with `wf-queue <queue> --lessons-take [--triage FILE]`: it prints the file and empties it under the lock a land's append takes, so a row appended meanwhile is neither lost nor read twice. The file is emptied only after the rows are written out, so a closed pipe or a killed call loses none. Never empty it by hand.
  - The fold groups the rows by `dest=` and places each group as that row of the table; the table is walked only for a row with no `dest=`.
- The command prints `lessons=filed N, triage M` (plus `, already K` on a rerun, plus ` triage_file=<path>` when M > 0, so the `LANDED` line that reaches the main conversation names the file) and exits 0 whatever the records hold; 2 is a usage error or an unreadable queue. A missing or empty record file is no records. An unparseable one is one triage row with its text.
- A rerun files nothing twice: a record whose id is already a line with the same text counts as `already`, and a triage row the task's block already holds is not added again.
- The step never fails a land. Any failure (the command, an unwritable directory, a timeout) prints `lessons=not run` and `cleanup` runs. A task that does not land (`CLOSED`) files nothing: its follow-ups stay prose in the driver's line.
- What stays with a project: a list of private names to scrub from a record before it is filed, and any check against its own tree beyond `touches:`. It runs `wf-queue --lessons` from its own `lessons_file` override, or checks the filed lines afterwards.

**`link_agent` under a driver parent**

- Under a parent of a `driver:` workflow (its states run one agent per visit) `link_agent` records the parent's step beside the agent (`agent_step`: its workflow, state and that state's visit).
  - Any other parent — a dispatcher whose `dispatch` adds an agent per visit — records none: its agents are never marked stale nor skipped.
  - The ledger's per-agent spend is independent of this: every `link_agent` call is also recorded with its time, the parent's state and that state's stage in `agent_links`, under any parent.
- `status` of the parent lists `LINKED AGENTS at <state> (visit N)`: each child agent linked at the current state — `linked at visit N → current`, or `linked at visit 1, now visit 2 → stale` (the agent's session ended; an earlier visit's agent whose session still runs is named so).
  - The non-driver agents linked onto the parent itself at this state (`role: "worker"` / `"decider"`) are listed too, so a workflow whose worker has no session of its own shows one.
- At a `_spawn` state (`work_spawn`, `plan_spawn`) the running agent linked at the state the parent stood at just before it is also listed. Routing steps such as an exec `plan_route` are skipped: the agent's session started at the state before them. The line reads `→ live (its session still runs): SendMessage it, spawn no second agent`.
  - A worker linked while the parent stood at `work` is still the one the spawn state would start.
  - A recon agent or a warm reviewer linked elsewhere is never listed.
- A driver answers a harness `[handback-send-enforce]` prompt that arrives while its session has not ended with the WAITING line only while its last line is a WAITING line, never a hand-back. For a pending report, the driver checks the current dispatcher link and delivers the line. A report already delivered by SendMessage gets only a plain `DELIVERED <task>` reply.
- A re-spawned driver takes only a `current` agent as this visit's, so no prompt renders a visit key: a fix round that SendMessages the same worker calls `link_agent` again, which re-records the step.
- After a restart, `resume`'s and the SessionStart pickup's sub-agent lines name an earlier visit's agent with no wake `SendMessage`:
  - `… — linked at its parent's review visit 1, the parent is now at visit 2: an earlier visit's agent — not woken; abort(…) once it is not needed`;
  - the same holds for one linked at another step of the parent than its current one: `… the parent is now at fix: an earlier step's agent — not woken …`.
- `driver:` on a workflow whose initial state is not a prompt state fails the load.

**Bookkeeping and the bundled `batch`**

- Bookkeeping is an exec: `mark_done` sets the task done with the landed sha as a note. When the queue header names `record_file:` (relative = beside the queue; the value is taken whole — no `# comment`), it also appends one line from the context: `- <date> <ID> landed <sha> | difficulty: … | model: …/… | review: …/… | rounds: N | tokens: worker=… review=… | report: <log dir>/report.md`.
- Bundled `batch`: `dispatch` starts each task with its context and spawns the DRIVER block as given. `collect` routes on the drivers' one-line answers (a worker or reviewer under a driver is the driver's; after a restart an orphaned line is relayed to that P's driver). A task workflow without `driver:` is still driven by the dispatcher itself.

#### The dispatcher agent (`dispatcher:`, opt-in)

The dispatcher agent is experimental: it is off unless `WF_DISPATCHER` is set, its instructions may change between releases, and it has been tried on one campaign so far.

By default the main conversation runs the dispatching session itself: every `start`, driver spawn, `link_agent`, `tasks` update and `slot_free`, in its own long context. With the opt-in a cheap agent does that, and the main conversation gets only what needs a decision.

```yaml
# bundled batch.yaml; a heir (`extends: batch`) inherits it
dispatcher:
  model: haiku
  effort: medium
  prompt_ref: dispatch-driver       # shipped templates/drivers/dispatch-driver.md; else a path, as in driver:
  env: WF_DISPATCHER                # the opt-in variable; no `env` = always on
  after: plan_queue                 # the main conversation still drives the states up to this one
  # agent_type: workflow:dispatcher # the default
```

**Turning it on**

- Set `WF_DISPATCHER=1` in the environment Claude Code starts in, e.g. the `env` block of `~/.claude/settings.json` or of the project's `.claude/settings.json`. Empty, `0`, `false`, `off` and `no` are off.
- It is an environment variable and not a queue header key for two reasons: `start` answers before any queue file is known, and the nesting depth below is set in the same place.
- Depth: main → dispatcher → task driver → worker → the worker's helper is four levels below the main conversation. Claude Code allows one less by default, so set `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=4` beside it. The DRIVER block says what the engine process sees in that variable.
  - A resumed agent takes the depth of its waker plus one. A driver's message that wakes the dispatcher leaves its next driver without the Agent tool.
  - So the [driver report gate](/hooks#driver-report-gate) refuses a driver's `SendMessage` to the agent that spawned it, and [A dispatcher too deep](#a-dispatcher-too-deep) covers a dispatcher that still is.
- Off, nothing changes: the workflow is as if it had no `dispatcher:`, and `start` answers byte for byte as before.

**What the engine does when it is on**

- `start` of the workflow ends its answer with a DRIVER block for the dispatcher: the Agent call, the link and wake instructions, the agent’s hand-backs, and the depth line.
- The `transition` reply that leaves the `after` state repeats the block through an exec chain if the agent is still unlinked. At `report`, `collect`, or `dispatch`, `start`, `status`, and `transition` show only the handoff in place of the prompt. This also applies when the dispatcher is a sub-workflow of `entry`.
- Read the block with `status({session_id, key: "dispatcher_call"})`. Spawn the agent, link it with role `driver`, then send it `continue`. The agent waits for that wake before reading its ID, the state prompt and any admitted lines.
- Only the linked dispatcher can start tasks under that session. It reads `status({session_id, key: "dispatcher_agent"})` on the dispatcher session and passes that id as `actor` to each task `start`.
- Each task session also carries `dispatcher_agent`. Linking a replacement refreshes that id. The task driver reads it to check the sender of a relayed `MAIN DECISION`.
- Before linking or leaving the `after` state, the main conversation still drives setup. A root campaign keeps that state as `dispatcher_after`. A nested campaign keeps its handoff and link on its own frame. Returning to the parent workflow ends the link for restart pickup.
- After an upgrade, pickup moves a saved nested campaign's session-level `dispatcher_call`, `dispatcher_after`, and `agent_id` to its frame. The linked dispatcher can then continue starting tasks. If the campaign returns to its parent before pickup, the return clears that link too.
- The engine checks the linked actor and reserves the child together under the parent lock. A second `start` of a live `context.task` under that parent is refused and names the running session, including when two servers start it concurrently. When that session's workflow has a `driver:` the refusal also names its `driver_call` key; when it has none (its task is driven by the main conversation) it says so instead of naming a key the session never had.
- After a Claude restart the SessionStart pickup names the dispatcher's `SendMessage` instead of the task sessions of its `tasks` key and what runs below them.
  - A sub-session `tasks` does not name is still listed for the main conversation.
  - The exception is a task session the dispatcher started and died before it wrote `tasks` (a direct child with a `task` and a `driver_call`; a task the main conversation drives itself stays listed to it): it is the dispatcher's, and its repeated `dispatch` finds it through the refusal above.
  - Before the session has left `after` with no agent linked, the pickup is unchanged.
- The `resume` reply of that session says the same (one owner, `dispatcherSplit`): the dispatcher's `SendMessage`, then only the sub-sessions its `tasks` key does not name.
- `dispatch` delivers its full prompt on every visit (`full_on_revisit`). `status` always answers with the full prompt; the one-line `Revisit #N` is the reply of the `transition` that re-enters a state already visited.
  - A dispatcher agent that acts on the reply of the transition that brings it back to `dispatch` would otherwise have no recipe in front of it and guess the task workflow of an admitted line.
  - A project heir that overrides `dispatch` keeps the flag, or its own `revisit_prompt` carries the recipe.
- The block also carries main's duties in this mode, once (the engine tells them at the moment they apply, so main need not remember them):
  - answer a task driver by recording `parent_answer` on its task session (`context_set`), a route only from the line's `routes=`; the engine holds it until the dispatcher has relayed it to the driver, then the driver reports to the dispatcher, not to main;
  - `lines added` for the refill, `retry` at `paused` when the engine could not take it (both named by the answer of a `queue_header` that raises the window); a queue write needs no message (the engine picks it, § Queue write picks);
  - what a `CLOSED` line means: the slot is free; with a terminal `queue_mark:`, the engine fails or releases a running line that the ended session still owns. A newer claim stays with its session;
  - a window change as `queue_header` with `until`, and what a repeated `reason=unanswered` question is.
- `status({ session_id, key: "routes" })` answers the session's transitions at its current state, `a|b|c` (`(none)` at a state with none; a context key named `routes` wins). The dispatcher reads it to put `routes=` on a `NEEDS-PARENT` line.
- A `transition` or `status` reply carries `UNANSWERED: task=<ID> session=<P> driver=<id> asked=<time> (<n> ago): <question>` for each driver question (`ask_parent`) in the session's sub-tree that no move has answered for over 10 minutes: the dispatcher's next pass shows an answer that never reached its driver, with no polling.
- A nonempty task `ask_parent` queues a main-conversation wake with the question and task session, even if a dispatcher is linked. A link does not establish that its agent is still running. Repeated writes while a wake is pending share its ID; the pane delivers it using a recoverable claim.
- A parent's answer to a `NEEDS-PARENT` is `context_set({session_id: <session=>, key: "parent_answer", value: "<route or decision>"})` on the task session; the owning conversation's workflow module wakes the linked dispatcher at `collect` or `dispatch`.
  - `collect` renders each held answer as `PARENT-ANSWER: task=<ID> session=<P> driver=<id>: <text>` (`{{parent_answers}}`) and refuses the dispatcher's `slot_free` and `stalled` (`unrelayed`) while one stands.
  - The engine's own pick is not refused: it admits no running line, and the answer stays held on its task session.
  - A dispatcher agent's turn cannot end while an answer is unrelayed, or at `dispatch` while an admitted line has no task session or driver. The `SubagentStop` hook names the missing calls, once per stop.
  - The question is no longer repeated as `UNANSWERED`.
  - The route `retry` is held and relayed like any other. It interrupts instead only on a task at a Codex limit wait. A state with no `retry` transition refuses it and names its routes.
- A driver that got the answer writes `context_set({session_id: <P>, key: "parent_answer_ack", value: "<first words of the answer>"})` first, before it relays the answer to the worker and before it clears `ask_parent`.
  - The question is then no longer repeated as `UNANSWERED`, and the engine does not repeat it as `reason=unanswered`: the answer reached the driver.
  - `status` of the task session shows `PARENT ASK: asked <time>, answered, acked <time>: "<answer>"`. Without an ack it shows `unanswered <age>`, or `answered, not relayed to the driver yet` while the engine holds the parent's answer; `sessions` shows the same as `[asks the parent: …]`.
  - The acked standing outlives the driver's clear of `ask_parent` (its next call) until the session moves or asks a new question; an empty ack answers nothing.
  - A STALE line of that session then says the answer reached the driver, so the idle time is the worker's.
  - A `transition` or `status` reply of the dispatching session carries each held `PARENT-ANSWER:` line its body does not already show (a revisit's short reply).
  - The dispatcher sends the driver `MAIN DECISION (quoted, the main conversation's own word): task=<ID>: <text>` and clears the key.
  - The driver then reports to the dispatcher, which frees the slot: no driver notification reaches the main conversation.
- A Codex run has no driver that can message it, so the task session keeps each `parent_answer` (not a `hold`).
  - Every later worker brief (`codex_brief`) ends with them verbatim under `Parent's answer`.
  - A review brief gets none: a ruling for a reviewer goes through the parent's rulings.
- A blocked task that waits for something is HELD, with a condition the engine checks: `parent_answer` of `hold until_done: <queue id>` (that line reached `done`) or `hold until_cmd: <command>` (run in the task's repo, exit 0 = met).
  - `hold deadline=<N>m|h until_…` sets how long the stale and `UNANSWERED` reminders stay silent: default 1 hour, at most 4 hours.
  - A hold with no condition, or on a task not standing at `blocked`, is refused. Any other answer ends the hold; the empty clear after a relay leaves it.
  - The line keeps its slot. The driver answers `HELD task=<ID> session=<P> until=…`, the dispatcher takes no action on it.
  - The watchdog checks holds each minute and wakes the dispatcher, or main for an agentless dispatcher, when a condition is met or a deadline passes.
  - `collect` also checks every hold on each visit (a queue read, or the command with a 5 second timeout) and lists `NEEDS-PARENT task=<ID> session=<P> reason=hold condition met: <condition>`.
  - It counts as handed only when a `status` or `transition` reply carrying the line is returned (`met_handed` on the hold, kept over a restart); a prompt that was rendered and dropped hands nothing.
  - Past the deadline the reminder returns, each visit, as `reason=hold <age>, condition not met: <condition>; still hold?`: a reminder is never silenced for good. A new `hold` restarts the deadline.
  - The plan pane's running row of a held task reads `held until <condition>`.
- Unlike `driver:` it records no `agent_step` and changes no wake rule of the session's children. A workflow declares `driver:` or `dispatcher:`, not both; an unknown `after` state fails the load.

**What the agent does** (`templates/drivers/dispatch-driver.md`)

- `dispatch`: one `start` per admitted line, the task driver's DRIVER block with `SPAWNER_DISPATCHER=<id>` appended to the spawn prompt, `link_agent`, then `dispatched` with the `tasks` key in the transition's `set`. A `tasks` entry (here or in `context_set`) whose `driver=` is not the agent linked with role `driver` to that task session is refused, and the error names that id; `driver=-` and a session with no linked driver are not checked.
- `dispatched` is refused while a running queue line has no active child task session; the error names the lines to start.
- `collect`: on a driver's `REPORT` line (a curator or research task that ended with nothing to route) the engine has recorded the line for the main conversation as a notice (the driver's `report_line`); no `CLOSED` message of the parent is awaited.
- The engine drops a task session that ended completed from `tasks` at its end (a failed end keeps its entry and slot).
  - The dispatcher standing at `collect`, the engine takes `slot_free` for it: the pick runs at once. If the pick reaches `dispatch`, the engine records `wake_owed` so the dispatcher is woken.
  - At `dispatch`, the engine records the slot as owed (`slot_owed`) and runs the pick when the dispatcher next enters `collect`. Another task's unrelayed `parent_answer` does not delay it.
- The agent so reads `tasks` first and calls its own `slot_free` only for a task still listed.
- `collect`: on a driver's `LANDED` or `CLOSED` line it first reads `tasks`: a task still listed gets `slot_free` with `tasks` in the `set`, a task the engine already freed (it ended completed) gets no `slot_free`. The engine holds the lines for the next LESSONS record and records it at once for a `stopped` task, with its reason and repo state.
- `paused`: the engine takes `retry` itself and wakes the dispatcher with `dispatch`. On main's message `retry` (the `queue_header` answer names it when the engine could not) the dispatcher takes `retry` with no `set`; every other message at a state it does not drive stays main's `continue`.
- At `collect`, `lines added` (a window raise without the pane) requests `refill` with no `set`. Recording a human-wait answer runs or queues a pick in the engine.
- `collect` or `dispatch`, on the message `dispatch` (the plan pane sends it after the engine picked a queue write, § Queue write picks) it reads `status` of D and starts the admitted lines first.
  - A project heir with its own `collect` must add `refill: pick` to its transitions (the state is replaced whole); without it the transition is refused and the dispatcher writes a `NEEDS-PARENT` notice for main.
  - `collect` absorbs `WAITING` lines and notifications, and relays a stray worker or reviewer line to that task's driver.
- A Claude usage-limit stop from a root or nested campaign's linked dispatcher, a task driver, or a worker linked at the task's current step records a wake on the campaign. The workflow module submits it to the owning conversation after the five-hour or weekly reset, even when main was idle and the plan pane is closed.
  - The reset comes from Claude's stop text or an exhausted window's reported `resets_at`. If no reset is available, the wake waits `stale_task_after` minutes (default 60). A statusline update can refine a fallback that is still pending.
  - To receive statusline resets, set `statusLine.command` in Claude Code settings to `node` and the absolute path to the installed `hooks/workflow-limit-statusline.mjs`, followed by your existing statusline command and arguments if any. The wrapper passes Claude's JSON input to that command.
  - Main verifies the link and sends `continue after Claude usage limit` to the dispatcher. The dispatcher wakes the task drivers, which wake their own workers. An owed dispatcher wake is covered by the same continuation.
- A driver that ended with no last line (a notification that it finished, or "ended without delivering a report") is not gone: a driver waiting on its worker ends this way.
  - The dispatcher waits while `status` shows a STALE line or a linked worker, wakes only the driver, and spawns a fresh one from `driver_call` only after a `SendMessage` to the driver fails with an error.
  - A STALE line that says `SendMessage the driver: wake your agent` (the worker was linked before the stale window, as after an API usage limit killed it) is the exception: the dispatcher tells the driver to `SendMessage` its worker "Continue from your transcript and files".
  - An `AGENT-PING` or `AGENT-LINE` line of the agent watch carries the message for one driver: the dispatcher sends it once.
  - A STALE line that says `driver gone: re-spawn from driver_call` (§ Human waits) is not waited on: the dispatcher spawns and links a new driver.
- A worker's writes keep a task from a stale escalation only while they say something of its driver.
  - Writes older than the owner's answer to the task's wait do not count.
  - Writes of a task whose linked workers have all ended their turns do not count; the STALE line says the worker handed back.
- When a task session ends `stopped` or `closed`, the terminal `queue_mark:` fails a running line it still owns.
  - Its driver's last line after a stop is `CLOSED … reason=stopped: … see=state stopped`; the dispatcher frees the slot like any `CLOSED` line.
  - The engine records `LESSONS` at once, with the reason and the repo state in the line, so the main conversation sees the stop.
  - `stop` (which ends the whole batch session) is taken only on the main conversation's word.
- A `NEEDS-PARENT` reaches the main conversation through the engine (a task's `ask_parent`, or a stale, unanswered or hold line the engine records), and the routes are read from `status` key `routes`. Main records `parent_answer` on the task session. The linked dispatcher wakes and relays the decision to the driver.
- Its only calls on a task session are `start`, `link_agent` and `status` with `driver_call` or `routes`.
- It decides nothing and has no `abort`, `delete`, `queue_mark`, `queue_edit` or `queue_add`.

**What reaches the main conversation.** The engine records each hand-back when it arises. The dispatcher agent sends main only the answer to a question of main's own.

- A record lives in `context.handbacks` of the dispatching session: `{id, kind, at, text}` under a stable id (a source that records again adds nothing), kept 7 days once acknowledged.
- The plan pane of the owning conversation delivers each record as one line: kind, task, session, then the reason or a short owed step. A long one is cut, and a long owed step is left to `status`.
- Lines pending together go as one prompt. Each record keeps its own durable claim (`claim`, `prepare`, `confirm-handback` in `session-cli`) and is acknowledged only after the host took the prompt.
- A line ends with `details: status({ session_id: "<D>", key: "handback:<id>" })`. That call answers the record whole, then a `Main:` line saying what to do.
- A claim whose holder died or is older than 120 seconds is taken again: a restart of the module redelivers an unacknowledged record and never an acknowledged one.
- The engine retires a record that became moot: an AWAITING when the owner answers or the session ends, a NEEDS-PARENT when the task is answered or ended.
- A delivered OWED or DEAD-AFTER record marks its queue line (`owed_handed`, `dead_after_handed`); a CODEX-WAIT record marks the dispatching session (`codex_waits_handed`) and is informational.
- The dispatcher writes the context key `handback_notice` on its session only for a case no engine record can see (a stray line, a refused close). A driver writes `report_line` on its session before a `REPORT` last line.

The records, as `status` answers them:

| Message | When | The main conversation's answer |
|---|---|---|
| `AWAITING task=<ID> session=<P> question=… answers: <routes>` | a task session entered a human wait (once per wait) | the owner `answer`s the session, or tells the user |
| a driver's `NEEDS-PARENT task=<ID> session=<P> …` line (`ask_parent`: the engine's own main wake, with the routes) | a task needs a decision; the engine records a repeat, with `reason=unanswered <n>`, once per ask when no answer moved the task and no driver acked one for over 10 minutes | `context_set` of `parent_answer` on the task session (a route only from `routes=`); the workflow module wakes the dispatcher. The engine holds the answer until relayed |
| `NEEDS-PARENT task=<ID> session=<P> reason=hold condition met: …` (or `reason=hold <age>, condition not met: …; still hold?` past the deadline) | the condition of the parent's hold on a blocked task is met, or its deadline passed unmet | a route as for any `NEEDS-PARENT`; or `hold` again |
| `NEEDS-PARENT task=<ID> session=<P> reason=stale …` | a task session stale for `stale_task_after` minutes (queue header, whole number of 1 or more, default 60), timed from a child's end when that is later; the engine records it once per stale episode | `status` of P, answer its driver, or tell the user |
| `NEEDS-PARENT task=<ID> session=<P> reason=agent-stalled agent=<id> …` | a linked agent stayed silent past `agent_parent_after` after its driver was pinged (`agent_ping_after`; [A silent agent](/action-states#a-silent-agent-—-ping-first-then-the-parent)) | look at the agent: answer its permission prompt, or stop it and tell the driver |
| `NEEDS-PARENT task=<ID> session=<P> reason=agent-ping agent=<id> …` (or `agent-line`) | the same watch on a task with no driver agent: a silent agent, or a last line nobody took | you drive the task: send what the line says |
| `REPORT task=<ID> session=<P> see=<file>` | a curator or research task ended with nothing to route (the driver's `report_line`); the slot is already free | read the file and tell the user; nothing to answer |
| `task=<ID> session=<P> wake me from the main conversation: SendMessage(…)` | the dispatcher is too deep to get a working driver (§ A dispatcher too deep) | make that `SendMessage` |
| `LESSONS lands=<n> session=<D>` + drivers' last lines | Every `lessons_every` lands, and at once for a stopped task (the engine holds the lines in `handback_lands`) | Judge each line |
| `OWED task=<ID> …` and `DEAD-AFTER task=<ID> after=…` | a line ended with `on_end_tell_parent`; a waiting line whose `after:` can never be met | do the step; the delivery writes `owed_handed` or `dead_after_handed` |
| `STARVED task=<ID> priority=<p> …` | a line an overlap keeps out past `starved_after:`, or one a task waits on that the pick cannot admit (§ A starved line) | end or answer the blocker, or `queue_edit` a `touches:` |
| `HANDOVER session=<D> state=<s> …` | a state it does not drive: `paused`, `pick_failed`, `cross_check`, `report` | drive that state; back at `dispatch` or `collect`, send a dispatcher agent `continue` (the module carries on by itself) |
| `AWAITING` or `NEEDS-PARENT task=<ID> session=cloud-<id> question=…` | a cloud session waits for an answer (§ Cloud window) | `answer` with that `session_id`: the user's words for `AWAITING`, its own decision for `NEEDS-PARENT` |
| `CLOUD task=<ID>: …` | a cloud line did not start, its run is silent or failed, or an answer was not taken (§ Cloud window) | tell the user; what it asks for is theirs to decide |

`lessons_every` is a whole number of 1 or more, default 5. Set it with `queue_header` or
`wf-queue --header-set lessons_every=N`; `lessons_every=` removes it. Picks and writes refuse invalid values.
For each LESSONS line, follow the `collect` prompt for a landed task.

- A decision that still reaches the dispatcher, `task=<ID>: <decision>`, is relayed to the driver as `MAIN DECISION (quoted, the main conversation's own word): task=<ID>: <decision>`. The driver takes a decision in that form as the parent's own answer to its NEEDS-PARENT (a bare relay was once read as the dispatcher asking, and answered with a second NEEDS-PARENT).
- The lessons are copied, never judged or turned into queue lines by the agent. A `CLOSED` line of a closed or released task reaches main in the same record: its driver writes it as `report_line`, and the engine swaps it for the line it held.
- A `LANDED` line that ends `lessons=filed N, triage M` needs no reading: its records are already filed. Only the triage file's rows are judged, in a batch; the line names the file (`triage_file=<path>`) when M > 0.
- A worker's, reviewer's or driver's line that reaches the main conversation is sent verbatim to the dispatcher.
- The turn-end line `DISPATCHING session=<D> running=<n>` is plain text, never sent. A `[handback-send-enforce]` prompt is answered with that line only.
- A question of the main conversation (a `?`, "tell me", "report back", "reply …") is answered with `SendMessage` to main: the dispatcher's plain text never reaches it. The [subagent stop gate](/hooks#subagent-stop-gate) refuses a plain-text answer once.
- Every end of the dispatcher's turn reaches the main conversation as a task-notification, which it ignores. No way to end a background agent's turn silently was found: it is a measured cost of the design, one wake of the main context per turn.

- The parent can choose `retry` at `blocked` to re-enter the task's first step. The session reclaims its line and uses the usual worktree preparation. A failed line goes to running with the retry difficulty bump. If already re-marked running, the session uses the queue's current difficulty. A session whose claim was superseded cannot retry that line.
- A `close` refused by an orphan child session of the worker (its agent gone) is cleared by the main conversation with `abort` on that child; the dispatcher and the drivers have no `abort` and hand back a NEEDS-PARENT naming it.
- The dispatcher agent is never replaced by the engine: a long-lived one auto-compacts like any agent and keeps running (checked on a recorded dispatcher run: two automatic compactions, then it went on).
  - After a context summary it re-reads `dispatch-driver.md` and `status({session_id: <D>, key: "dispatcher_call"})` before its next transition: the summary may drop the instructions and the spawn prompt's overrides.
  - The workflow's `dispatcher:` block takes no `refresh:` key any more; one written for an earlier release is accepted and ignored.
- Replacing a dead or broken dispatcher is the main conversation's, by hand, and the only replacement there is:
  - It spawns a fresh dispatcher from `dispatcher_call` itself (a replacement the old one spawned would be the old one's child, and report to it), links it with `link_agent` (role `driver`), then sends it `continue` or the explicit restart wake. When the old one still answers, main messages it `RETIRE new=<id>`. The old one stops driving. It can still relay a late legacy hand-back.
  - Drivers read `status({session_id: P, key: "dispatcher_agent"})` before each report. They use one `SubagentHandback` when the linked dispatcher spawned them, and `SendMessage` when it is a different agent. The dispatcher appends its id to each driver spawn prompt, including re-spawns; an unknown spawner uses hand-back for relay.
  - The [driver report gate](/hooks#driver-report-gate) holds the first rule: a driver's `SendMessage` to its spawner is refused.
  - `link_agent` of a different dispatcher records the old id (`dispatcher_replaced`) and the fresh dispatcher is shown a `REBIND:` list (`tasks` entries with an agent driver): rendered as `{{rebind}}` in bundled `collect`, appended to the `transition` / `status` reply of a heir's own `collect`.
    - It probes each driver once with `DISPATCHER CHANGED: your dispatcher is now <id>; nothing to do.`. Reports use the current link even before the probe. A replacement resumed by a driver message may run deeper; a message from the main conversation resumes it at the top level and restores depth.
    - The driver sends one `REBOUND task=<ID> session=<P> dispatcher=<id>` to the currently linked dispatcher. A driver mid-flow then refreshes its task status and continues. A driver awaiting an agent, NEEDS-PARENT, or AWAITING ends its turn after the acknowledgment. An earlier NEEDS-PARENT stays handed up.
    - The dispatcher then records `dispatcher_rebound`, which ends the list. The task sessions already carry the new `dispatcher_agent`.
  - A bundled task's done prompt renders the queue's recorded SHA in its LANDED line. Following a manual replacement, the engine saves that line in the dispatcher's `landed_reports`, even if the driver cannot deliver it. The engine includes the saved lines in its LESSONS record and clears them with it.
  - Everything a fresh dispatcher needs is in the session's context keys and the queue: `tasks`, `landed_reports`, `handbacks` and `handback_lands` (the engine's), `drivers_respawned` (task ids whose driver was re-spawned once); held parent answers and owed steps are the engine's. A stray wake of the old agent can start nothing twice: `start` of a running task is refused.

**Switching it on mid-campaign**

- Older drivers can still send their hand-backs to the main conversation that spawned them. Main relays those reports to the linked dispatcher. Switch on an empty window if the campaign still has drivers using the older instructions.
- A second root session on a scratch queue makes the user's plan pane show that queue: a probe should use the project's own queue or end the scratch session before looking at the pane.

Not verified by a live run yet: a `SendMessage` between two dispatchers. A live probe verified where a task driver's report goes while the dispatcher has handed back (a second task's LANDED reached the dispatcher while a NEEDS-PARENT was open) and a spawn at the fourth level.

#### A dispatcher too deep

A driver with no Agent tool, or a dispatcher whose own Agent call is refused with `nesting limit`, means a message woke the dispatcher from below. Only a wake from the main conversation restores its depth.

- The driver reports `NO-AGENT-TOOL task=<ID> session=<P>`. The dispatcher relays nothing to it and spawns nothing.
- It writes the notice `task=<ID> session=<P> wake me from the main conversation`. The engine adds the call for main: `SendMessage({to: "<dispatcher id>", message: "respawn driver <P>"})`.
- Woken by it, the dispatcher spawns a fresh driver from `driver_call`, links it and puts its id in `tasks`.

A report needs no other carrier. A driver's `SubagentHandback` leaves its spawner's depth as it was. A replaced dispatcher is the one that a driver still reaches by `SendMessage`, and the path above covers it.

#### Module mode (`WF_DISPATCHER=module`, opt-in)

The dispatcher agent's work is mechanical, so with `WF_DISPATCHER=module` no dispatcher agent runs: the plan pane module of the main conversation's window does it in code. Any other "on" value keeps the agent. Module mode is opt-in until a campaign has proven it; the agent path stays as it is.

**What runs where**

- The engine links the module, as the pseudo agent id `workflow-module`, when the session leaves the `after` state (bundled: `plan_queue`). `start` and that `transition` answer with a `DISPATCH MODULE` block in place of the DRIVER block: main spawns nothing. A session that left `after` before the switch is linked by one `link_agent({session_id: D, agent_id: "workflow-module", role: "driver"})`; the engine refuses that id unless `WF_DISPATCHER=module`.
- The engine says what is due as data: `status({session_id: D, key: "module_dispatch"})` is a JSON plan (the lines the last pick admitted, the task sessions with their drivers, the ones whose slot is free, the drivers to spawn, the parent answers to relay, the wakes owed). On a session a dispatcher agent drives, the key is refused: the agent reads `status` with no key.
- The module runs a pass on each refresh of the pane (every 15 s, and when a driver reports) through the same workflow tools an agent would call (`$.mcp.call`), plus the host's agent spawn and message:
  - at `dispatch`: `start` of each admitted line with `actor: "workflow-module"`, then the task's driver spawned from its own `driver:` block (`SPAWNER_DISPATCHER=workflow-module` appended) and linked, then `dispatched` with `tasks`;
  - at `collect`: `slot_free` with the rest of `tasks` once a task session has ended or stands at an unanswered human wait (the slot comes from the engine's state, not from a driver's line), `refill` for a raised window, `stalled` when nothing runs and the last pick admitted nothing;
  - a task past the stale window (the watchdog's `reason=stale` episode) gets its driver pinged once per episode, with the dispatcher agent's ping (`wake your agent` when its worker went silent); a refused ping respawns the driver as below;
  - a parent answer (`parent_answer`) goes to the driver as `MAIN DECISION (quoted, the main conversation's own word): task=<ID>: <answer>`, then the key is cleared; a task resumed from a human wait gets a `Continue` message.
- A driver delivers each report by one `SubagentHandback` when its dispatcher is `workflow-module`; the module takes it from the host (`agent.report`), so main sees none. What main must hear is already an engine hand-back (`handbacks`), delivered by the pane as in agent mode; what the module cannot do (a refused start, a driver it cannot reach) becomes one too.
- Effort: the host's spawn takes no effort, so a driver runs at its agent type's own (`agents/driver.md`), not at the `driver:` block's `effort`.
- Spend: a module-mode task names `workflow-module` as its `dispatcher_agent`; the ledger's spend never counts it as an agent (it is code, with no transcript), so a land's agent count and cost are its real agents'.

**Only while the window is open.** Module code runs inside the main conversation's Claude Code window. With that window closed nothing dispatches: running drivers go on, but no slot is freed, no line starts and no answer is relayed until it is open again; the session and its queue lose nothing meanwhile.

**Restarts, limits and stopped drivers**

- After a restart the module wakes, once, each driver of a running task that the host no longer lists; a driver that cannot be reached is spawned again once (`drivers_respawned`), the second time it is a hand-back for main. After a Claude usage limit resets, the module wakes every running driver.
- A driver the user stopped (stopping background agents) is never spawned again: the host refuses messages to it, and the module hands the task to main.

**Host facts this rests on** (verified live on Claude Code 2.1.354 in a scratch session): a plugin's spawns are not held by the session's start cap (109 spawns from a timer, none refused; the concurrent cap is 64); a spawn after the user stopped the background agents succeeds, while a message to a stopped agent is refused; a plugin-spawned agent's permission prompt appears in main's window, labelled with the plugin, and the agent waits for it.

**Switching an in-flight run over:** at a quiet moment (no driver mid-step is safest), set `WF_DISPATCHER=module` and restart Claude Code. Then link the module with the `link_agent` call above, or start a new batch run. The old dispatcher agent ends with the restart; drivers the restart ended are woken or spawned again by the module.

#### Agent types

The plugin ships four subagent types in `agents/`:

- `workflow:driver` (haiku/medium).
  - It follows the task-driver rules: probe a WAITING agent once on a later wake (after the hand-back, before the notification), and answer a notice that an agent waits on its own background work with the WAITING line only, while the shipped worker, recon and reviewer prompts make an agent wait in foreground calls and never end a turn with live background work.
  - Of the workflow tools it has only `start`, `status`, `transition`, `context_set`, `link_agent`, `queue_mark` and `queue_edit`, so a driver cannot `abort`, `delete`, `create` or `modify` a session.
- `workflow:dispatcher` (experimental, haiku/medium), spawned only under the opt-in above.
  - Of the workflow tools it has only `start`, `status`, `transition`, `context_set` and `link_agent`, so it cannot `abort` or `delete` a session, nor mark, edit or add a queue line.
  - Its rules are one file, `templates/drivers/dispatch-driver.md`, which its spawn prompt names.
- `workflow:recon` (sonnet/medium) and `workflow:reviewer` (opus/high), both read-only: no Edit tool, a Write tool limited by a PreToolUse(Write) hook to the task report directory. That is an absolute path in scratch space with a `<task>.log` / `<task>-logs` directory in it, outside any git work tree, no `..`; a write inside the worktree is refused.
  - Both also have the `Skill` tool: a spawn prompt's `Skills to load first:` line (bundled `planning` and `explore` fill it from `{{loaded_skills}}`) is loaded before any read.

#### The read-only Bash gate

A PreToolUse(Bash) hook (`hooks/read-only-gate.mjs`) refuses a Bash call made by those two types unless every pipeline segment starts with a declared reader, and refuses any write.

**Readers allowed**

- An ALLOW list: `ls cat head tail wc rg grep jq find git log/show/diff/status/grep/blame…` plus the config `read` list.
- `envAllowed` names the variables a `NAME=value cmd` prefix may set. Any other assignment is refused; `GIT_*`, `PAGER`, `LD_*`, `DYLD_*`, `PATH`, `BASH_ENV`, `ENV`, `IFS` stay refused even when listed.
- Also refused: `$( )`, backticks, brace expansion (nested `{{},-i}` included), `printf -v`, a variable in a command word, a variable or glob as a redirect target, a descriptor duplicate that is not the whole word (`>&1foo` writes the file `1foo`), `perl -i`, `python -c`, `node -e`, `tee`, `dd`, `cp`/`mv`, `find -delete`.

**Writes refused**

- Redirects into the tree; `git commit/add/rm/mv/stash/reset/checkout…`; `sed -i`; `rm/mv/cp`.
- Plus the project's `.claude/read-only-commands.yaml`: `{ "read": ["apq"], "write": ["apq patch", "/regex/"], "env": { "APQ_READ_ONLY": "1" }, "envAllowed": ["APQ_TEST"], "agents": [...] }`.
- Only when a segment starts with a project `read` CLI, the gate exports `env` before the command (other allowed calls pass unchanged).

**Which calls it sees**

- Measured (a real `claude -p` run with a dumping PreToolUse hook, 2026-11-07): the payload of a subagent's Bash call carries `agent_id` and `agent_type`, the main session's carries neither, so it is never touched.
- Measured again 2026-11-08 with a real `workflow:recon` agent: a write-class Bash call was refused, so the payload carries the qualified name and the gate compares `agent_type` exactly against `agents` — default `workflow:recon`, `workflow:reviewer`. A bare `reviewer` or `other:reviewer` is never matched unless a project lists it.

**The rewrite**

- For a read-only agent the read-only hook owns the single rewrite: it exports `env` (only for a project `read` CLI), then applies the pool gate to the prefixed command (`pool-gate-hook` stays out), so a wrapped heavy command still carries the variables.
- A rewrite it emits carries `permissionDecision: "allow"` (auto mode refuses an unallowed rewritten call) only when every segment is one of:
  - a project `read` CLI;
  - a default that reads no file (`cd echo printf pwd test date basename dirname true false`);
  - a stdin filter behind a pipe with no file operand (`head tail wc sort uniq cut nl tac tr grep rg`). For grep / rg the value of a value-taking flag is not an operand, so `grep -C 3 x` and `rg -m 5 x` qualify while `grep -C 3 x f` does not; never behind `xargs`, never with `--files0-from`.
- The allow skips the permission system for the whole call. So a call that needs the rewrite (a project reader's env export, a pool wrap) and carries a file-reading default (`apq lint a.hx; cat ~/.ssh/id_rsa`, `apq lint a.hx | xargs head`) is DENIED with `run it in its own call` — the env is neither dropped silently nor exported without an allow.

**What this gate is and is not**: it guards a reviewer / recon against ACCIDENTAL writes, not an adversary — shell parsing cannot close every path.

- The guarantees are exactly three: no Edit tool and a Write limited to the report directory, the project's CLI read-only env, and the allow list of readers above.
- Out of scope, named:
  - a reader reached by a path (`./ls`, `/tmp/x/cat` — judged by its base name);
  - a flag injected by an inherited variable (`sort $FLAGS`; an allowed call cannot set one);
  - an allowed reader that is itself scriptable;
  - a file the call reads that it should not.
- A rewrite by a hook outside the plugin (e.g. RTK's own) is not composed — Claude Code keeps one `updatedInput` — so the refusal list is the guarantee and the env is defence in depth.
- A project extends a type in its own `.claude/agents`.
- Takes effect after a Claude restart.

## Calibration report

`wf-calibration [--since DATE] [--project PATH] [--findings-key KEY] [--json]` folds `ledger.jsonl` per project × workflow × difficulty band of the FINAL difficulty (1-3, 4-6, 7-10, `-`) × stage × model/effort: tasks, review rounds (entries into the state `review`; the `review*` states summed, routing aside, only for a workflow with no `review` state), escalations, tokens, outcomes, verdicts. Lines without stage data count under stage `-`.

- Task-level figures count once per task, on its first stage row.
- `claim` counts tasks whose final difficulty is >=2 off the claim.
- `$` is the USD the line's agents spent at that stage:
  - it comes from `spend.by_agent`: each agent's spend goes to the stage its `link_agent` call was at;
  - a row with no stage — a driver linked at the dispatcher's `dispatch`, an agent only a context key names — or one the task did not run goes to a row of stage `-`, never another stage's.
- `$/task` is that over the tasks with a measured agent there.
- `-` when none is on record (a line from before the record), `>=` when an agent there could not be read or priced.
- The ledger line carries `project`, `task` (the queue line id), `visits`, `verdict`, `plan_handoff`, `agent_ids` (`agent_id_<stage>`) and `counts` (length of each context list; `--findings-key` sums one).

## Routing census

`wf-routing-census [--project PATH|DIR] [--from TS] [--to TS] [--cut TS]... [--json]` answers whether the report and the wakes of a worker, reviewer, recon or investigator reached the driver that owns it or the main conversation. It reads a project's Claude Code transcripts and writes nothing.

- `--project` is a project path (default: the working directory) or a transcript directory. One pass over a large project takes under a minute.
- `--from` and `--to` keep the messages in `[from, to)`; the history before `from` still decides each agent's state.
- Each `--cut TS` splits the range into windows, so a change and its effect are two rows. A cut outside `(from, to)` is refused.
- `--json` prints the same figures as data.

The window table has one row per window:

- `tasks` is the number of distinct driver descriptions started in the window.
- `reports`, `waiting`, `other` and `twin` are messages (the count that reached main).
- A `twin` is a `finished` notice that repeats a hand-back sent to the same recipient within 5 seconds, and is not counted twice.
- `distinct main` is the messages that reached main, twins left out, and `per 20 tasks` is that over the tasks.
- `bg wakes` is the runs woken by the worker's own background shell, and how many of those messages went to main.
- `answers (acked)` is the parent's answers recorded in the window (`context_set` of a non-empty `parent_answer`; the dispatcher's clear is not one) and, in brackets, the `parent_answer_ack` writes of the drivers: an answer with no ack may have been lost on the way.

The wake-source table says what started the worker's run, and where its message went (owner, main, a third agent):

| Source | Meaning |
|--------|---------|
| own bg shell, driver finished | The shell's notice woke the worker after its driver stopped with nothing live and its parent got the `finished` notice. |
| own bg shell, driver parked | The same wake while the driver was waiting with a live child. |
| own bg shell, driver running | The same wake while the driver was mid-turn. |
| SendMessage | A message from another agent resumed the worker. |
| spawn prompt | The run is the worker's first. |
| own sub-agent notice | A notice from the worker's own child started it. |
| other | The worker had no earlier input, or a human message started the run. |

A message to a worker the main conversation resumed itself is left out, because reaching main is right there. A driver's own messages are not counted.

A meta line counts as the harness's own only when its `isMeta` flag lies among the first 2,500 characters of the line. This is how the first census was taken, and its verified figures depend on it: a longer meta line (a skill body, a relayed coordinator message) counts as a start of a run.

On the project that census read, up to 2026-11-26T15:13Z, the cuts `2026-11-18T17:53:41Z` and `2026-11-25T23:21:13Z` reproduce its table: 147 of 156 own-shell wakes to main with the driver finished, 71 of 71 to the driver while it was parked, 5 of 10,682 for every other source, and 2.49, 0.67 and 8.64 distinct messages per 20 tasks.

## Curator

The curator tidies what a project's runs leave behind: memory, the model table, the queue, unfiled lessons, skills. It is a bundled workflow, `curator`, and the ENGINE decides when it runs. A project turns it on with `.claude/curator.yaml`, or with the queue header's `curator: <path>` (relative = beside the queue; `curator: off` turns it off). No config, no curator.

```yaml
# .claude/curator.yaml
edits: propose          # default: the run applies nothing; `direct` applies what the rules below allow
memory_meaning_edits: propose   # `direct` (with `edits: direct`) also applies a verified memory edit that changes a rule's meaning
high_yield: 5           # findings of one run that halve a job's interval
difficulty: 5           # the admitted line's difficulty (the workflow's model_table maps it)
priority: high          # the admitted line's priority: urgent|high|normal|low (default high)
jobs:                   # a job runs only when it is listed; `enabled: false` turns one off
  hygiene: { every: 10, require: [workflow, touches], rules: [{ match: { id: "^ENG-" }, require: { workflow: "^engine-task$" } }], forbid_words: [], research_workflow: my-task }
  memory: { every: 20, dirs: [~/.claude/projects/<project>/memory], index: MEMORY.md, index_budget_bytes: 4096, new_files: 5 }   # index: a name, a `*` pattern or a list
  calibration: { every: 5, workflows: [.claude/workflows] }
  lessons: { every: 10 }
  skills: { every: 20, dirs: [~/.claude/skills], transcripts: ~/.claude/projects/<project>, min_transcripts: 3 }
  docs-sweep: { every: 15, command: "ls docs", prompt: "name the pages the code no longer matches" }
```

A job's options other than these are its own: a `notes:` text is guidance the judge reads.

The `hygiene` job reports only where a check applies:

- `require` asks a pending line that is not parked, at a write too, so unparking a line that lacks a required key is refused;
- `duplicate` compares the whole text of open lines, so a shared opening quote is no duplicate;
- `forbid_words` reads every line that is not done, parked and failed ones included.

The `hygiene` job's `research_workflow: <name>` is for a project that runs its `kind: research` lines through a task workflow of its own. Unset, the `research` check flags an open research line with no `research-task` workflow file in the project, or whose own `workflow:` has no `research` in its name. Set, a line with no workflow passes when `.claude/workflows/<name>.yaml` (or `.yml`) exists, and a line whose `workflow:` equals `<name>` passes; a missing file is still flagged.

### When a job is due

| Job | Due when |
|-----|----------|
| `hygiene`, `lessons`, `skills`, a project job | its lands since its last run reach its interval |
| `memory` | the same, or its index is over `index_budget_bytes` (once it grew since the last run), or `new_files` memory files are new |
| `calibration` | one model row (`workflow stage model/effort`) has interval-many new lands |

- A land is a task session of the queue's lines that ended with outcome `completed`, one per task id; curator runs are not counted. With no queue, the project's own lines count.
- Each run records `found` and `changed` per job. Nothing found doubles the job's interval, up to 40. `high_yield` or more halves it, down to 5. A run recorded again (a retry) tunes nothing twice.
- The record is `<STATE_DIR>/curator/<project>/state.json`.
- `wf-curator due [--queue F | --project D] [--json]` is the dry run: each job's interval, count, last run and why it is due; exit 0 when one is.

### How a run starts

- Under a dispatcher, a pick with a free slot and a due job adds `CURATOR-<date>-<n>` (workflow `curator`, priority `high` unless the config's `priority:` says otherwise, `touches: []`). It is admitted like any line, behind a user's `urgent` line; the pick summary says `curator: added …`.
- `priority:` is one of the queue's `urgent|high|normal|low`; any other value is a config error, so the pick reports `curator: not admitted, …` and adds nothing.
- While a curator line is pending or running, no second one is added. One that failed today holds the next until tomorrow (`curator: held, …`). A config the engine cannot read keeps the run out and never fails the pick.
- Only the id shape `CURATOR-YYYY-MM-DD-N` is the engine's: a user's own `CURATOR-…` line is an ordinary line.
- With no dispatcher above it, the `transition` that ends a task session shows `CURATOR-DUE: <jobs> — start it: start({workflow: "curator", …})`, its context carrying the session's `queue_file`.

### What a run does

`claim` → `plan` and `counts` (execs, no model) → `judge` (one agent) → `judge_check` → `verify` (one independent agent, only for text edits) → `apply` → `record` → `present`.

- **Counts** are scripts: memory orphans, dangling links and the index budget (the link forms and the hub rule are below); the hygiene findings; calibration rows and each `model_table` row change's like-for-like evidence (below); triage rows and owed steps; tool-error shapes seen in `min_transcripts` transcripts, and skill usage.
- **Memory links.** A memory file links another as `[text](file.md)`, as `[text](file)` (an index that says «targets omit `.md`»; a `#heading` is cut) or as `[[target]]` (also `[[target|label]]`, `[[target#heading]]`). A URL, a `#anchor` and a link to a file of another kind (`](shot.png)`) are no memory link. A `[[target]]` names `target.md`, else the file whose frontmatter `name:` is `target`; a link with a `/` leaves the dir and is not counted.
  - A topic file is reached, not only linked: an index links a hub, the hub links notes, and every note on any chain of links from an index is no orphan.
  - `index:` may also be a list or a `*` pattern (`index: [MEMORY.md, "hub_*.md"]`): every file it names is an index (its own `links` counted, the notes it lists are its members). The first entry is the one the byte budget and the size trigger read.
  - A file's `indexes` are the indexes that list it. A file no index lists gets the indexes whose chain reaches it, so one two hubs' chains reach is multi-indexed. A link between two notes is no membership: the walk never continues through a file another index lists. An index's `links` counts its own links of both forms.
  - A link to no file is dangling, from an index or from any file the walk reached (`index` names that file). A `[[missing]]` link has `target: missing`.
- **Calibration evidence.** A tuning change is a commit whose diff changes a `model_table` row (the file parsed at the commit and at its parent; a comment or other edit is none; `escalate` and `review` rows are not read).
  - A change without a commit comes from the ledger: a settings file over the workflow, or another override, that no commit shows. The row a stage's lands recorded switches and stays for 5 lands of one difficulty.
  - It has `commit: null`, so there is nothing to revert, and is dated by the first land on the new row. Escalated lands and reviews on a `model_table.review` variant are not read.
  - Per changed stage and difficulty band, the counts hold that band's lands on each side, split into process-shape cells: the stages that spent, and no, one or several review rounds.
  - A cell gives n, the median and mean of THAT stage's `spend.by_agent` USD, review rounds, escalations and verdicts (findings with the job's `findings_key`). The whole task's spend is never compared.
  - A land that recorded the row its stage ran on goes to the side whose row for its difficulty it ran on (else `off_row_lands`); a land at a difficulty whose row did not change is in neither side.
  - A cell under 5 lands on either side is `thin`; a change of thin cells only is "not enough lands yet".
- **Judge** writes one plan: each job's `found`, edit ops (`move-index`, `move-file`, `replace`, `revert`, `queue-add`), proposals, the user's decisions.
- **Verify** checks every `replace` before it may be applied. Moves skip it.
- **Present** hands back `REPORT task=<ID> session=<P> see=<present.md>`: done, proposed, decisions. It is a notice: the dispatcher frees the slot itself and the parent answers nothing.

### Consent and history

- `edits: propose` applies nothing: every op is a proposal.
- `edits: direct` applies moves, and a verified `replace` of a tool skill. A `preferences-*` skill stays a proposal.
- A memory edit that changes a rule's meaning stays a proposal too, unless the config says `memory_meaning_edits: direct` (default `propose`): then a verified one applies. Creating a new memory file is always a proposal (a `replace` of a file that does not exist, or with an empty `old`).
- The hygiene job's single-value fills (a rule pattern with one admissible value, see `queue_add`) apply under `edits: direct`, on pending and backlog lines, through `queue_edit`'s path with a `from: curator` note.
  - `present.md` lists each under Done as `filled <id>: <key>: <value>`; a key a concurrent write had already set is not reported.
  - Only those findings carry a `fill` and get no proposal. Any other finding, under `edits: propose` or on a running line included, stays a proposal.
- A tool fix is a `queue-add` op: `task` is the queue line as `queue_add` takes it. `check-plan` refuses one without `id`, `difficulty` 1..10, `touches` and `text`, or an `engine-task` one without `repo`.
  - Under `edits: direct` the apply step adds the line to the run's queue through the `queue_add` path (the queue lock, the line's checks), with a `from: curator` note naming the run and the op.
  - `present.md` lists it under Done as `queued <id>`; undo is `queue_mark` `dropped`.
  - A refused add (a taken id, an unknown `kind:`) or a run with no queue file stays a proposal with the refusal. Under `edits: propose` the queue is not touched.
- A change to a skill that has a bundled copy (`templates/skills`, `templates/skills-stack`) is never applied live, in any op (a `revert` of a commit that touched one included): it is a proposal that names the bundled file, for an engine-task line whose land syncs the live copy. A live-only edit would leave `check-skill-sync.sh` reporting drift and refuse every engine commit.
- Each applied op is one commit of a shadow git directory, `<STATE_DIR>/curator-history/<target>.git`, used with `--work-tree=<target>`. The target never gets a `.git`.
- `wf-curator history log|diff|revert --target <dir> [--rev <sha>]` reads it or undoes one edit; a revert whose lines changed since is refused.
- A skills edit names the error shape it should reduce; the next run measures that shape and proposes a revert when it did not go down.

The judge's and verifier's models come from the workflow's `model_table` (stages `judge`, `verify`; sonnet/high). A project tunes them in its own heir, `.claude/workflows/curator.yaml` with `extends: curator`.
