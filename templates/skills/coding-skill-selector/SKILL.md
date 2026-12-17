---
name: coding-skill-selector
description: Select and load coding skills by file extensions and domains
---

## Coding skill selector

Load coding skills for the languages/domains THIS TASK will touch.

1. `Skill("preferences")` + `Skill("architecture")` — EXCEPT on a read-only
   route. The gate prompt's stack line names the active workflow
   (`[N] explore @ load_skills`, `[N] debugging @ load_skills`): those two
   never write code, and both skills only govern WRITING (style, abstraction
   thresholds), so on them skip this step, and skip any personal
   `preferences-<lang>` skill from rule 3 too (keep `lang-<x>` and tool
   skills — they are needed to READ code correctly). `investigate`,
   `planning`, review and every coding route load the full set.

2. **Language menu** (preferred path): the session's routing prompt included a
   "Project language menu" block — an engine-run scan with per-extension file
   counts and tool probes. A `(gate: <tool> gate-hook)` marker names the
   tool that answers the read gate. If a registered hook script is missing, it
   passes quietly: refresh the installed plugin and restart Claude Code before
   relying on that gate. Pick from it ONLY the languages this task will
   actually touch: counts are a hint (1 stray file ≠ project language), the
   task text decides. Do NOT re-scan the project yourself.
   No menu in this session (spawned agent, scanner unavailable, empty block) →
   fallback: determine extensions from the task's files yourself.
   Tool-bound skills (a skill that mandates a CLI tool) load ONLY when the
   language's menu line ends in an available-probe marker — `(<tool> OK)`
   vs `(<tool> missing)` — or, when there is no menu or the language's line
   is absent from it, after one `command -v <tool>` probe succeeds. Tool
   unavailable → skip the tool skill and work with regular tools; a tool
   discipline only applies where the tool exists.

3. By file extension (menu-picked or fallback):
   - .py → `Skill("lang-python")`
   - .hx → `Skill("lang-haxe")`, plus `Skill("hxq")` per the tool-bound rule
     above (`hx … (hxq OK)`, or `command -v hxq` succeeds)
   - .as → `Skill("lang-as3")`
   <!-- Add your own language mappings, e.g.: -->
   <!-- - .cs → `Skill("preferences-csharp")` -->
   <!-- - .cpp, .h → `Skill("preferences-cpp")` -->
   <!-- - .c → `Skill("preferences-c")` -->
   <!-- Pair language skill with personal preferences skill if you have one (e.g. `preferences-haxe`) -->

4. **Top-up rule**: if mid-task you touch a file of a language whose skills
   are not loaded (task turned out wider than it looked) — load that
   language's skills per rule 3, including its tool conditions, BEFORE
   editing the file.

5. By domain (detect from imports, paths, or task description):
   - Pony (`-lib pony`, `pony.xml`, `pony.*` imports, `@:listen`/`@:auto`/`@:own` metas) → `Skill("domain-pony")`
   - YOLO / object detection → `Skill("domain-yolo")`
   - Pixi.js (imports from `pixi.js`, PIXI globals) → `Skill("domain-pixi")`
   - Person re-identification (ReID) → `Skill("domain-reid")`
   - Game dev (physics, precision, camera, sprites) → `Skill("domain-gamedev")`
   - UI components / display-tree apps (ownership, state, events) → `Skill("domain-ui")`
   - Diagnosing a bug / fixes that don't stick after 2+ rounds → `Skill("debugging")`
   - Haxe code built for the cpp target (`-cpp`, hxcpp, externs to C++, `cpp.*` imports) → `Skill("target-hxcpp")`
   - OpenFL/lime on a NATIVE target (`lime test|build mac|windows|linux|ios|android`, a `cpp`/`native` define in project.xml, `#if cpp` code paths) → `Skill("target-hxcpp")` + `Skill("target-openfl-native")`; OpenFL html5 only → neither

6. By tooling/platform:
   - CMakeLists.txt / CMake build → `Skill("build-cmake")`
   - .github/workflows / CI / GitHub Actions → `Skill("ci-github-actions")`
   - AWS Lambda / .NET deploy → `Skill("aws-lambda")`
   - MCP server setup / .mcp.json / MCP troubleshooting → `Skill("mcp-setup")`
   - Claude Code settings.json / hooks / permissions / plugin config → `Skill("claude-code-config")`
   - Workflow YAML in templates/ or .claude/workflows/ → `Skill("wf-yaml-authoring")`
   - Setting up / tuning a project linter, or a new project with no lint
     config → `Skill("lint-setup")` (skip if not installed; it loads the
     user's `preferences-lint` lists itself — neither loads for normal
     coding/review)
   - Fetching web docs / external content → `Skill("web-reading")`
   - Verifying a web/canvas app via Playwright or a browser MCP (screenshots, captures, perf) → `Skill("browser-verify")`

7. If 3+ independent files or parallel work → `Skill("task-delegation")` —
   EXCEPT when you are a spawned sub-agent (the gate prompt's stack shows
   `subagent` at the root): a worker never spawns agents of its own, so the
   skill is dead weight there — skip it.

Call `Skill(name)` for EVERY matched skill.

**Stack skills — offer, never install silently.** The skills for languages,
domains and tools above (`lang-*`, `domain-*`, `hxq`, `hxq-write`,
`target-hxcpp`, `target-openfl-native`, `build-cmake`, `aws-lambda`, `ide-zed`) ship with the
workflow plugin but are NOT copied to the machine until asked for. When a rule
above maps this task to one of them and it is not installed (the `Skill` call
finds nothing), look at the state in `~/.claude/workflow-state/skills/wf-skills
list --json` (`$STATE_DIR/skills/wf-skills` when STATE_DIR is set; the link is
rewritten at every session start):
- `"state": "available"` → tell the user ONCE in this conversation, in one
  line: "Skill `<name>` is shipped but not installed; install it with
  `wf-skills add <name>`" (give the full path of that link as the command), and
  carry on without it. On a yes, run the command yourself and load the skill;
  if `Skill` still does not find it, it loads from the next session.
- `"state": "deleted"` → the user removed it: say nothing, never offer it again.
- `"state"` other than those, or the name is not in the list → no offer; the
  gap check below applies.
Never run `wf-skills add` without the user's yes.

**Gap check**: If files involve a language/domain/tool with no matching skill above, ask the user: "No skill for [X] — proceed without, or create one first?"
