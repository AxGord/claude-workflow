import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

// ENG-ANSWERED-WAIT-DEAD-DRIVER: the workflow module sends the linked driver of an answered wait its wake and records
// what the host said of the send, so a gone driver is known at once. This runs the real pane module in the host's
// plugin-test harness (`claude plugin test`, as scripts/test-pane.sh does) with a fake session CLI.

const hasClaude = spawnSync("claude", ["--version"]).status === 0;
const DRIVER = "a1d00000000000001";
const AT = "2026-11-07T10:01:00.000Z";

type Want = "confirm" | "refuse" | "none";

function scenario(name: string, want: Want, refusal?: string): string {
  return `
test(${JSON.stringify(name)}, async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  const session = JSON.parse(SESSION)
  session.agent_id = ${JSON.stringify(DRIVER)}
  session.stack[0].current_state = 'hold'
  session.human_wait = { frame: 0, state: 'hold', answer: { route: 'go', at: ${JSON.stringify(AT)}, driver: { agent: ${JSON.stringify(DRIVER)} } } }
  sessionText = JSON.stringify(session)
  refusal = ${JSON.stringify(refusal)}
  const calls: string[][] = []
  let settled = false
  sessionCli = argv => {
    const [, , action, , , id, key, ...rest] = argv
    if (!action!.endsWith('-driver-wake')) return { exitCode: 0, stdout: '', stderr: '' }
    calls.push([action!, id!, key!, ...rest])
    let stdout = 'ok'
    // a line still awaiting a slot answers the claim with nothing
    if (action === 'claim-driver-wake') stdout = settled || ${JSON.stringify(want)} === 'none' ? '' : 'token'
    if (action === 'prepare-driver-wake') stdout = 'ok\\n' + ${JSON.stringify(DRIVER)}
    if (action === 'confirm-driver-wake' || action === 'refuse-driver-wake') settled = true
    return { exitCode: 0, stdout, stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  for (let i = 0; i < 3; i++) await clock.advance(15_000)
  const toDriver = sent.filter((m: any) => m.to === ${JSON.stringify(DRIVER)}) as { text: string }[]
  const last = calls.filter(c => c[0] === 'confirm-driver-wake' || c[0] === 'refuse-driver-wake')
  expect(calls[0]).toEqual(['claim-driver-wake', 'wf-root', ${JSON.stringify(`driver:${AT}`)}])
  ${
    want === "none"
      ? `expect(toDriver).toHaveLength(0)
  expect(last).toHaveLength(0)`
      : `expect(last).toHaveLength(1)
  expect(last[0]![0]).toBe(${JSON.stringify(`${want}-driver-wake`)})`
  }
  ${
    want === "confirm"
      ? `expect(toDriver).toHaveLength(1)
  expect(toDriver[0]!.text).toContain("status({ session_id: 'wf-root' })")
  expect(toDriver[0]!.text).toContain('its owner answered its human wait')`
      : ""
  }
  ${refusal !== undefined ? `expect(last[0]!.slice(3)).toEqual(['token', ${JSON.stringify(refusal)}])` : ""}
})
`;
}

it.skipIf(!hasClaude)(
  "the module sends an answered wait's driver its wake and records what the host said",
  () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-driver-wake-")));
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
        .replace("let missingRecipient:", "let refusal: string | undefined\nlet missingRecipient:")
        .replace(
          "  missingRecipient = undefined\n",
          "  missingRecipient = undefined\n  refusal = undefined\n",
        );
      const cases = [
        scenario("a delivered wake is confirmed", "confirm"),
        scenario("a refused wake is recorded with the host's reason", "refuse", "it is gone"),
        scenario("a line waiting for a slot gets no send", "none"),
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
      // the harness ran all the scenarios, not none
      expect(output).toMatch(new RegExp(`\\b${cases.length} pass`));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  330_000,
);
