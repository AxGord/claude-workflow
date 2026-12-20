---
title: Deterministic dispatch
description: What the host refuses on a wake, which dispatch steps are pure routing, and the ranked lines that remove the agent links
---

# Deterministic dispatch

Research reading of 2026-12-20 (RES-ENG-DETERMINISTIC-DISPATCH), sections 1 to 5, verbatim. Paths and line numbers cite the trees named in section 1.

## (1) What the host refuses on a wake, and what a plugin module can do
Readings: engine tree b9ae0833a4cd0d4be045b5652da2e0f66dd4854c; host Claude Code 2.1.353 (`~/.local/bin/claude -> versions/2.1.353`); 2026-12-20. Sources: the host's type file, written when the plugin-authoring skill loaded (`/private/tmp/claude-501/bundled-skills/2.1.353/…/plugin-authoring/types/claude-code.d.ts`, 32415 lines, cited "d.ts:<line>"), its `reference.md`, and literal strings read with a python mmap search over the host binary (`…/bundles/2.1.353@aa46899d581d.6c279b95/claude.app/Contents/MacOS/claude`).
- The pane code (hooks/plan-pane.tsx 1234-1292) does this: `sendDispatcherWake` = `$.session.send({to:{agentId}, text})`. If the result is not delivered and the reason contains `was not resumed:`, or `$.agent.list()` shows the agent `completed|failed|killed`, it falls back to `$.prompt.submit` of a "Resume it with SendMessage" handoff to main. A reason `no live teammate of this session has the address` at dispatch/collect gets a "spawn a replacement" handoff instead. Any other refusal → `continue` (retried on the next refresh, no main fallback).
- A message CAN resume an ended agent. d.ts:917-922 (AgentStatus): "Ended is `completed`, `failed` or `killed` (stopped); a message may yet resume one, under the same id." `$.session.send` is the same path as the SendMessage tool (d.ts:6868-6873, `session.send` "the SendMessage tool, or `$.session.send`"). `isDelivered: true` means queued at the recipient, never read (d.ts:18421-18431).
- What the host refuses when it resumes. Literal strings in the binary ("was not resumed" occurs 21 times, "was not resumed:" 5 times):
  a. "…ended when the user stopped the background agents, and was not resumed. Only Claude's own message from the main conversation can resume it." Ends with a period, not a colon. This is the ONLY case where "only main can wake it" is literally true: an agent the user stopped.
  a2. "…ended when the user stopped the background agents, and was not resumed: the check of whether this turn may resume it failed. Its work stays stopped until the user asks for it." (offset 85957380). Even main cannot resume this one until the USER asks. It contains `was not resumed:`, so the pane hands main a "Resume it with SendMessage" handoff that cannot succeed.
  b. "was not resumed: this turn was stopped, or a newer message from the user is waiting. It can be resumed in the turn that answers that message."
  c. "<name> was not resumed, and your message was not delivered: this session has no room for another agent now, or has started as many as it may between two messages from the user." A resume counts as an agent start, under the concurrency cap and a per-user-message start cap.
  d. Resume-scoping refusals (forked-skill record missing, worktree unverifiable, agent type's plugin not loadable, transcript cut: `subagent_resume_*`).
  e. "Agent was not resumed, and your message was not delivered. A further message to it will try to resume the agent." Found beside the orphan/killed task-notification text, so probably an agent orphaned by an earlier process exit (context inferred, unverified).
  f. "…stopped when the container was restarted… It was not resumed: …" (offset 87190640): the container-restart case.
- So the answer to «это 100%?» is NO. Only main can resume an agent the user stopped (a), and in case (a2) not even main until the user asks. The host also refuses (b)/(c) for a time. A normally completed agent is resumable by a plugin's send.
- A plugin module CAN start a fresh agent: `$.agent.spawn({prompt, subagentType, model, …})` (d.ts:4535-4569). It runs in the background under the plugin's origin and answers `{model, agentId}` or `{deny}`; "past a Stop or a host's limit nothing is spawned". A spawn made by a timer after the hook returned counts as depth 1. Its answer arrives as its own `turn.complete`. `$.agent.limits()` gives the cap (d.ts:365-367): "by default 64, or 32 in some hosted sessions or with 4 GiB of memory or less" (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`), and "the model's own spawns may have a different limit". With `parentAgentId` + `subagentType:"fork"` it rebuilds a resting agent, "refused where a resume of it would be" (d.ts:640-655).
- Other host capabilities a no-agent dispatcher needs, all present:
  - `agent.report` hook: sees every agent report before the parent does; `{consumed}` takes it, so the parent gets no notice (reference.md:480; d.ts:6160-6190). A driver's LANDED/AWAITING line can be routed by code, not by a haiku relay.
  - `$.mcp.call(server, tool, args)`: calls the workflow MCP tools with no permission prompt (d.ts:3784-3810).
  - `$.agent.call`: runs a tool as an agent's own call.
  - `$.ui.notify(text)`: native OS notification through the person's channel (d.ts:3362-3384).
  - `$.prompt.submit`: a main turn (d.ts:4204-4216).
  - `$.ui.toast`: a weaker channel; the pane uses it only for knob feedback (plan-pane.tsx:1484-1509).
- Not verified (needs a live session):
  - whether cap (c) applies to `$.agent.spawn` and plugin sends as it does to the model's;
  - whether a fresh `$.agent.spawn` is allowed after the user stopped background agents;
  - how a plugin-spawned agent's MCP calls meet permission prompts in the background.
- Wake-fallback gaps, read from code, not reproduced:
  - (a), (c) and (e) do not contain `was not resumed:`. The pane reaches main for them only through `$.agent.list()` showing the agent ended. If the list has already dropped a long-ended agent, sendOwedWakes takes neither branch and retries on every refresh with no main fallback: a possible silent stuck wake.
  - (a2) matches the substring, but its main handoff cannot work: only the owner can unblock it.

## (2) The dispatcher's job, step by step
Source: agents/dispatcher.md (26 lines), templates/drivers/dispatch-driver.md (309 lines), anyparse .claude/workflows/slice-dispatch.yaml, src/engine.ts at b9ae0833. Its own contract: "You decide nothing" (dispatch-driver.md:6). No step below needs judgment.
| step | today | without an agent | host capability needed |
|---|---|---|---|
| admission / pick | engine already (pick exec, `pickOnQueueWrite`, `slot_free` on completed end, owed pick at collect; engine.ts ~1960-2040) | already engine | none |
| task start (`start` per admitted row, workflow column copied) | haiku copies the columns | engine starts child sessions in the pick, or module `$.mcp.call` | none / MCP call |
| driver spawn from the DRIVER block (src/driver.ts) | haiku Agent call | module `$.agent.spawn` with the block's model/effort/type/prompt | spawn an agent |
| `link_agent` + `tasks` set | haiku | engine on the spawn's agentId | none |
| slot bookkeeping on LANDED/CLOSED/REPORT/AWAITING | partly engine (completed end drops `tasks` and picks), rest haiku `slot_free` | engine on terminal/human-wait entry | none |
| AWAITING relay | haiku SendMessage to main (the client-project loss) | engine already marks the queue line `awaiting` (src/human-wait.ts:1-5); module notifies | show UI (`$.ui.notify`) |
| NEEDS-PARENT (+`driver=` `routes=`) | haiku appends and relays | engine knows both; module submits to main | inject main prompt |
| PARENT-ANSWER relay to driver | haiku | module `$.session.send`, fallback a fresh driver from `driver_call` | message / spawn an agent |
| OWED / DEAD-AFTER (`owed_handed` marks) | engine computes, haiku relays then marks | module submits to main, engine marks on claim | inject main prompt |
| LESSONS threshold (`lessons_pending` ≥ N) | haiku counts and relays | engine counter + main prompt | inject main prompt |
| STALE / UNANSWERED / hold met | engine watchdog detects; haiku pings the driver, hands to main once | module send + main prompt, `stale_reminded` in engine | message agent, inject main prompt |
| driver gone → respawn (`drivers_respawned` cap) | haiku | module spawn | spawn an agent |
| DELIVERY / stray worker line relay | haiku | gone if module consumes reports via `agent.report` and routes by the link map | consume reports |
| restart / usage-limit wake | module wakes dispatcher, dispatcher wakes drivers | module wakes drivers directly | message agent |
| REBIND / replacement / HANDOVER | haiku | disappears with the agent | none |
| CODEX-WAIT | haiku relays | notify or pane row | show UI |

## (3) The task driver (agents/driver.md, 261 lines)
- Pure routing:
  - the status → prompt → transition loop;
  - "Spawn ONE worker/reviewer" with the prompt verbatim, then `link_agent` (role rules are fixed);
  - WAITING lines;
  - DELIVERY → take the transition;
  - tokens from the notification;
  - the once-per-wait probe;
  - the AWAITING hand-back and the resume on `HUMAN-ANSWER route=`;
  - Delivering reports (the SPAWNER_DISPATCHER comparison);
  - REBOUND;
  - after-restart "Continue from your transcript and files";
  - respawn on a running session (`current`/`live` rules);
  - copying lessons JSON verbatim into `set`;
  - CLOSED prose lessons (a `sed` of named sections);
  - the decider spawn trigger (FIXES with `design=yes`, round cap from `max_fixes`).
- Two steps need a reader of prose (could be a rule or a substantive agent):
  - driver.md:49 and the `land_failed` bullet: `gate_failed` / `land_failed` "a failure the slice can fix" → `fix`, else retry/close;
  - driver.md:162-163: "a prompt mentions asking the user, or leaves a choice open" and "unsure what the prompt wants" → NEEDS-PARENT. These exist only because state prompts are prose.
- Worker answers are fixed one-line shapes (`DONE … report=`, `BLOCKED`, `VERDICT X … design=yes|no`), parseable by code. The decider (opus) is substantive work and stays an agent.

## (4) What the owner sees with no agent, and what is missing
- Shown deterministically (hooks/pane-view.ts, docs/dashboard.md at b9ae0833):
  - `⏸ Awaiting you (n)`: question, links, wait age, fold;
  - Next with answered waits first;
  - Running, Waiting/blocked reasons, Failed with spend, Done and report rows;
  - Sessions and Pool tabs;
  - `/wf-window`;
  - driver hand-back messages drawn by outcome (plan-pane.tsx:1762-1783).
- The dashboard page's `⏸ Awaiting you` has a text box and one button per route, which posts to `POST /api/session/<id>/answer`. The owner can answer a human wait with no agent today.
- Missing:
  - Push. The pane calls `$.ui.notify` 0 times, `$.audio.play` 0 times and `$.agent.spawn` 0 times (`grep -c` over hooks/plan-pane.tsx + hooks/pane-view.ts at b9ae0833). No other tracked file uses them either. `$.ui.status` only clears. `$.ui.toast` serves only knob feedback, and the shell hooks in hooks/hooks.json surface no AWAITING.
  - An owner inbox for NEEDS-PARENT/OWED/DEAD-AFTER/LESSONS: the pane counts 0 hits for `ask_parent`, `owed_handed`, `dead_after`, `lessons_pending`.
  - Today the owner learns of a wait only by looking at an open pane or the dashboard. That matches the day-late AWAITING.
- An agent-free owner channel needs:
  - an engine-recorded hand-back record with a dedupe key (the owner-wake claim protocol in src/session-cli.ts already exists);
  - `$.ui.notify` once per record;
  - a pane section per kind;
  - for decisions, the existing dashboard answer endpoint, extended to `parent_answer`.

## (5) Ranked ENG lines (cheapest-biggest first)
1. ENG-PANE-OWNER-NOTIFY: the module raises `$.ui.notify` (and a `$.ui.status` count) once per new awaiting line and per engine-recorded hand-back, deduped by key in engine state. touches hooks/plan-pane.tsx, hooks/plan-pane.test.tsx, docs/dashboard.md. difficulty 3. Risk: noise; `no-channel` when notifications are off; runs only while the owning session is open.
2. ENG-WAKE-FALLBACK-COVERAGE: any `isDelivered:false` naming "not resumed", or an agent absent from `$.agent.list()`, falls to the main handoff ((a), (c) and (e) miss today's `was not resumed:` test). A refusal saying "until the user asks" ((a2)) goes to the owner as a notification, not to a main resume handoff. A wake that stays unsent is logged. touches hooks/plan-pane.tsx, hooks/plan-pane.test.tsx. difficulty 2. Risk low: a main prompt where a retry would have worked.
3. ENG-HANDBACK-ENGINE-RECORD: the engine records every hand-back itself (NEEDS-PARENT with driver/routes, AWAITING, OWED, DEAD-AFTER, LESSONS threshold, REPORT, CODEX-WAIT) as owed main wakes; the module delivers them by `$.prompt.submit`; the dispatcher stops relaying. touches src/engine.ts, src/session-cli.ts, hooks/plan-pane.tsx, templates/drivers/dispatch-driver.md, docs/queue.md. difficulty 5. Risk: double delivery while both paths live (needs the claim protocol); the main prompt still needs main idle.
4. ENG-MODULE-DISPATCH: replace the dispatcher agent with engine + module. The engine starts the admitted sessions in the pick; the module `$.agent.spawn`s each driver from its DRIVER block and links it; an `agent.report` hook consumes driver reports into an engine call that does the bookkeeping; respawn and stale pings run from the module. touches src/engine.ts, src/driver.ts, hooks/plan-pane.tsx, agents/dispatcher.md, templates/drivers/dispatch-driver.md, docs/queue.md. difficulty 8. Risk:
   - module variables die on reload, so all state must live in the engine;
   - several sessions or owners on one queue;
   - unverified spawn caps and permissions for plugin-spawned agents;
   - nothing runs while the owning session is closed (as today).
5. ENG-ENGINE-DRIVES-AGENT-STATES: workflows declare spawn specs and answer-line grammars per state; the engine plus module drive tasks with no driver agent; a classifier exec or a fallback agent only for the two prose-reading steps (driver.md:49, 162-163). touches src/engine.ts, src/driver.ts, templates/*.yaml, agents/driver.md, hooks/plan-pane.tsx. difficulty 9. Risk: largest; every prose prompt becomes declarative; edge flows (probe, DELIVERY, respawn, decider) must be re-specified.

