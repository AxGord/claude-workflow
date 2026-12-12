---
title: "Use case: the engine builds itself"
description: How the engine's own changes go through the engine they change, how one queue carries lines of two repositories, how a field report becomes a landed line, with the ledger's numbers
aside: false
pageClass: use-case
---

# Use case: the engine builds itself

This plugin builds itself: a dispatcher runs engine changes as queue lines on the engine they change. The [anyparse page](/use-case-anyparse) follows a line through the pick, worker, gate, reviews and land. This page covers what is particular to engine lines.

## A change reaches running sessions without breaking them

Engine lines run `engine-task` (`.claude/workflows/engine-task.yaml`, extending `batch-task`). The worker uses its own worktree on branch `eng/<id>`, leaving the loaded checkout untouched; `npm run check` is its gate.

Only the land touches the loaded checkout. It fast-forwards master to the tree the gate passed and runs `npm run build`. A red build takes the merge back and rebuilds master.

What a session sees of the new code depends on which process runs it:

| What changed | When a running session sees it |
|---|---|
| Hook scripts and their built hook or CLI modules, scripts, modules outside the server import closure | At once on the next call after the build |
| Plan pane source | Reloads in open sessions; pane changes have been observed without a restart |
| Driver templates | On the next agent spawn, when the driver is read by path |
| Skills | After the land syncs them to the live skill directory |
| A workflow file of a project | In sessions started after the change; running sessions keep their definition |
| Server-reachable modules, agent types, hook configuration, plugin configuration, runtime dependencies, bundled workflow YAML | After a Claude Code restart; bundled YAML also reloads on a full workflow reload |

The land prints `RESTART Claude` and up to five files when the server's import closure or another restart-bound file changes. It computes the closure for both revisions; tests, fixtures and skill history do not count. Otherwise it prints `no restart needed` and how changes take effect. A restart suspends sessions and `claude --resume` continues them, sub-agents included ([FAQ](/faq#claude-code-restarted-is-my-session-lost)). The checkout is loaded as in [Manual (for development)](/getting-started#manual-for-development).

## One queue, two repositories

A project's queue may carry a line that changes another repository. The line names its `repo:` and its `workflow:`, and its session starts with that repository as cwd, so the repository's own workflow file, gate and land apply.

```yaml
- id: ENG-EXAMPLE
  repo: mcp-workflow-engine
  workflow: engine-task
  touches: [src/pool.ts, src/pool.test.ts]
  text: ...
```

- The window and the pick are the project's, so engine lines and project lines run side by side.
- `touches:` are compared only between lines of the same repository.
- The land lock is per repository: an engine land does not wait for a project land.
- A Landed row of such a line in the plan pane draws its commit from the line's `landed <sha>` note: the commit is in the other repository.

## A field report becomes a line

A defect found while the engine runs another project arrives as a queue line, with the facts the reporter had, and lands through the same path. A line of `kind: bug` is reproduced first: the worker starts only after a reproducer has written a failing test, or said the defect cannot be tested.

Two from the [changelog](https://github.com/AxGord/claude-workflow/blob/master/CHANGELOG.md):

- ENG-DELIVERY-KEY-ADVANCES. A sibling project's investigator had delivered its report, but a command it started was still alive, so its turn never ended and the driver waited for a notification that never came. A state that declares `delivers: <key>` now takes the agent's `context_set` of that key as the delivery and moves the driver on.
- ENG-SPEND-PLACEHOLDER-AGENT-DROPS-TOTAL. Two landed rows in the plan pane had no price. The ledger showed a driver had linked the literal `PENDING` as an agent id, and the whole total was dropped. `link_agent` now refuses such an id.

## The numbers

The same ledger as the anyparse page, cut to the engine's own `engine-task` runs. Its agents are not recorded stage by stage, so the stage and recon panels are not drawn. Tap a figure to read how it is counted.

<UseCaseNumbers of="engine" />

<style>
/* the prose keeps a reading width; the scenes take the whole column */
.use-case .vp-doc > div > :where(p, h1, h2, h3, ul, ol) {
  max-width: 720px;
}
</style>
