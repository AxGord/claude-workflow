---
name: coding-skill-selector
user-invocable: false
---

Select and load coding skills by file extensions and domains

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
   - .hx → `Skill("lang-haxe")`, plus `Skill("apq")` per the tool-bound rule
     above (`hx … (apq OK)`, or `command -v apq` succeeds)
     - plus `Skill("apq-write")`, after `apq` and under the same condition, on
       a route that edits or creates .hx (coding, bug-fix, testing,
       file-code). A read-only route (review, exploration, debugging,
       investigate, planning, file-review) loads `apq` alone; a write there
       tops up `apq-write` (rule 4).
   - .as → `Skill("lang-as3")`
   <!-- Add your own language mappings, e.g.: -->
   <!-- - .cs → `Skill("preferences-csharp")` -->
   <!-- - .cpp, .h → `Skill("preferences-cpp")` -->
   <!-- - .c → `Skill("preferences-c")` -->
   <!-- Pair language skill with personal preferences skill if you have one (e.g. `preferences-haxe`) -->

4. **Top-up rule**: if mid-task you touch a file of a language whose skills
   are not loaded (task turned out wider than it looked) — load that
   language's skills per rule 3, including its tool conditions, BEFORE
   editing the file. The same goes for a write skill: when a route that
   loaded `apq` alone comes to its first write to a .hx (a debugging fix, an
   investigate quick fix, a review's fix), load `Skill("apq-write")` BEFORE
   that write.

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

**Stack skills load by name.** The skills for languages, domains and tools
above (`lang-*`, `domain-*`, `apq`, `apq-write`, `target-hxcpp`,
`target-openfl-native`, `build-cmake`, `aws-lambda`, `ide-zed`) ship with the
workflow plugin, which serves them itself: they are not in the skill list, and
`Skill("<name>")` loads one wherever the plugin is enabled. Nothing to install.
When the `Skill` call finds nothing (the plugin is not enabled in this
project), carry on without it; the gap check below applies.

**Gap check**: If files involve a language/domain/tool with no matching skill above, ask the user: "No skill for [X] — proceed without, or create one first?"
