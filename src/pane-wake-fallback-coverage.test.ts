import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

// The pane's `sendOwedWakes` once handed a refused dispatcher wake to main only on a reason containing
// `was not resumed:` or an agent that `$.agent.list()` still showed as ended. This runs the real pane
// module in the host's plugin-test harness (`claude plugin test`, as scripts/test-pane.sh does), with
// the agent listed as live (so only the refusal text can hand the wake over) or absent from the list
// (a long-ended agent the host has dropped), and a refusal text the host really emits, and reads what
// the pane sent over several refreshes.

const hasClaude = spawnSync("claude", ["--version"]).status === 0;
const AGENT = "agent-ended";
const WAKE = "queue-added";

const REFUSALS = {
  "user stopped the agent (a)": `${AGENT} ended when the user stopped the background agents, and was not resumed. Only Claude's own message from the main conversation can resume it.`,
  "no room to resume (c)": `${AGENT} was not resumed, and your message was not delivered: this session has no room for another agent now, or has started as many as it may between two messages from the user.`,
  "orphaned agent (e)":
    "Agent was not resumed, and your message was not delivered. A further message to it will try to resume the agent.",
  "resume scoping (d)": `${AGENT} could not be loaded from its plugin, so the agent was not resumed.`,
  "container restarted (f)": `${AGENT} stopped when the container was restarted. It may have done some or all of its work by then. It was not resumed: send it a message, or launch a new agent, if you still need the work.`,
  "turn stopped (b), control": `${AGENT} was not resumed: this turn was stopped, or a newer message from the user is waiting. It can be resumed in the turn that answers that message.`,
};

const STOPPED_UNTIL_USER_ASKS = `${AGENT} ended when the user stopped the background agents, and was not resumed: the check of whether this turn may resume it failed. Its work stays stopped until the user asks for it.`;

const NO_TEAMMATE = "no live teammate of this session has the address";
const UNKNOWN_REFUSAL = "a refusal text this engine does not know";

type Expect = "main" | "owner" | "log-once";

type Options = {
  /** How the host's agent list shows the agent; absent from the list when unset. */
  listed?: "running" | "completed";
  /** A second refusal text the host answers with from the fourth refresh on. */
  then?: string;
  /** What the handoff to main must say. */
  handoff?: string;
};

const RESUME = "Resume it with SendMessage";
const REPLACE = "its linked agent is gone";

function scenario(name: string, refusal: string, want: Expect, options: Options = {}): string {
  return `
test(${JSON.stringify(name)}, async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  const session = JSON.parse(SESSION)
  session.agent_id = ${JSON.stringify(AGENT)}
  session.stack[0].current_state = 'collect'
  session.context.wake_owed = ${JSON.stringify(WAKE)}
  sessionText = JSON.stringify(session)
  // The agent is gone from the host's list: endedAgent stays undefined.
  refusal = ${JSON.stringify(refusal)}
  listedAs = ${JSON.stringify(options.listed)}
  const confirmed: string[] = []
  sessionCli = argv => {
    const [, , action, , , , key] = argv
    let stdout = 'ok'
    if (action === 'claim-owner-wake') stdout = confirmed.includes(key!) ? '' : 'token'
    if (action === 'confirm-owner-wake') confirmed.push(key!)
    return { exitCode: 0, stdout, stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  for (let i = 0; i < 6; i++) {
    if (i === 3 && ${JSON.stringify(options.then)} !== undefined) refusal = ${JSON.stringify(options.then)}
    await clock.advance(15_000)
  }
  const toAgent = sent.filter((m: any) => m.to === ${JSON.stringify(AGENT)}).length
  const toMain = sent.filter((m: any) => m.to === SID)
  // eslint-disable-next-line no-console
  console.log('RESULT sends-to-agent=' + toAgent + ' prompts-to-main=' + toMain.length + ' confirmed=' + JSON.stringify(confirmed) + ' toasts=' + JSON.stringify(toasts) + ' logs=' + JSON.stringify(logs))
  ${
    want === "main"
      ? `expect(toMain).toHaveLength(1)
  expect((toMain[0] as { text: string }).text).toContain(${JSON.stringify(options.handoff ?? RESUME)})
  expect(confirmed).toEqual(['agent-main:${WAKE}'])`
      : want === "owner"
        ? `// main cannot resume this agent: it must not get a resume handoff; the owner sees a pane line and a log line
  expect(toMain).toHaveLength(0)
  expect(toAgent).toBeLessThanOrEqual(1)
  expect(logs.filter(l => l.includes('stays stopped until the user asks'))).toHaveLength(1)
  await $.command.run({ command: 'wf-plan', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)
  expect(texts.some(t => t.includes('waits for you to ask') && t.includes('${AGENT}'))).toBe(true)`
        : `// a live agent and an unknown refusal: retried on refresh, logged once, never handed to main
  expect(toMain).toHaveLength(0)
  expect(toAgent).toBeGreaterThan(1)
  expect(logs.filter(l => l.includes('not woken'))).toHaveLength(1)`
  }
})
`;
}

it.skipIf(!hasClaude)(
  "a refused dispatcher wake reaches main (or the owner) instead of retrying silently forever",
  () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-wake-coverage-")));
    try {
      for (const entry of [".claude-plugin", "hooks", "types"])
        fs.cpSync(entry, path.join(dir, entry), { recursive: true });
      const harness = path.join(dir, "hooks", "plan-pane.test.tsx");
      let setup = fs.readFileSync(harness, "utf8").split(/^test\(/m)[0];
      const handler = ": { isDelivered: true }\n  })";
      expect(setup).toContain(handler);
      setup = setup
        .replace(
          handler,
          ": refusal !== undefined ? { isDelivered: false, reason: refusal } : { isDelivered: true }\n  })",
        )
        .replace(
          "on('agent.list', () => ({ value: endedAgent ?",
          "on('agent.list', () => ({ value: listedAs ? [{ id: 'agent-ended', status: listedAs }] : endedAgent ?",
        )
        .replace(
          "let missingRecipient:",
          "let refusal: string | undefined\nlet listedAs: string | undefined\nlet missingRecipient:",
        )
        .replace(
          "  missingRecipient = undefined\n",
          "  missingRecipient = undefined\n  refusal = undefined\n  listedAs = undefined\n",
        );
      const cases = [
        ...Object.entries(REFUSALS).map(([name, text]) =>
          scenario(`refusal ${name}`, text, "main", { listed: "running" }),
        ),
        scenario(
          "refusal stopped until the user asks (a2): not a main handoff",
          STOPPED_UNTIL_USER_ASKS,
          "owner",
          { listed: "running" },
        ),
        scenario("unknown refusal of an agent gone from the list", UNKNOWN_REFUSAL, "main"),
        scenario(
          "unknown refusal of a listed live agent: logged once",
          UNKNOWN_REFUSAL,
          "log-once",
          { listed: "running" },
        ),
        scenario("two refusal texts for one wake: logged once", UNKNOWN_REFUSAL, "log-once", {
          listed: "running",
          then: "another refusal text this engine does not know",
        }),
        scenario("no live teammate, agent gone from the list: replacement", NO_TEAMMATE, "main", {
          handoff: REPLACE,
        }),
        scenario("no live teammate, agent listed as ended: resume", NO_TEAMMATE, "main", {
          listed: "completed",
        }),
      ];
      fs.writeFileSync(harness, setup + cases.join("\n"));
      let output = "";
      try {
        output = execFileSync("claude", ["plugin", "test", dir], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 300_000,
        });
      } catch (error) {
        const e = error as { stdout?: string; stderr?: string };
        output = `${e.stdout ?? ""}${e.stderr ?? ""}`;
        throw new Error(output, { cause: error });
      }
      expect(output).not.toMatch(/\(fail\)|[1-9]\d* fail/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  330_000,
);
