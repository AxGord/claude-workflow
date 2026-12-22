// ENG-PANE-NOTIFY-KEY-OVER-64: a long queue id once made the owner notify key exceed the host's 64 characters, the
// host threw, and every refresh retried and logged the failure again. Runs the pane in the real `claude plugin test`
// harness (see pane-more-row-stays.test.ts for the pattern).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const HAVE_CLAUDE = spawnSync("claude", ["--version"], { stdio: "ignore" }).error === undefined;

const PANE_TESTS = String.raw`
const LONG_ID = 'ENG-' + 'A'.repeat(40)

test('a 44-character queue id raises one owner notification and no failure log', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  answerWith(owedWait(LONG_ID, SINCE))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(15000)
  await clock.advance(15000)
  expect(logs.filter(l => l.includes('owner notify ' + LONG_ID) && l.includes('Error'))).toEqual([])
  expect(notices).toEqual([{ text: LONG_ID + ': Which route?', title: 'Awaiting you' }])
  await clock.settle()
})

test('a notify that throws is logged once over several refreshes', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  noticeAnswer = new Error('notify refused')
  answerWith(owedWait('ASK-1', SINCE))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(15000)
  await clock.advance(15000)
  expect(logs.filter(l => l.includes('owner notify ASK-1'))).toHaveLength(1)
  await clock.settle()
})
`;

/** The source of the real pane test from `from` up to and including the first `end` after it. */
function part(source: string, from: string, end: string): string {
  const start = source.indexOf(from);
  expect(start, from).toBeGreaterThan(0);
  return source.slice(start, source.indexOf(end, start) + end.length);
}

describe.skipIf(!HAVE_CLAUDE)("ENG-PANE-NOTIFY-KEY-OVER-64", () => {
  it("notifies a long id once, and logs a throwing notify once", () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-pane-notify-key."));
    try {
      for (const d of [".claude-plugin", "hooks", "types"])
        cpSync(join(root, d), join(dir, d), { recursive: true });
      rmSync(join(dir, "hooks", "plan-pane.test.tsx"));
      const real = readFileSync(join(root, "hooks", "plan-pane.test.tsx"), "utf8");
      const header = real.slice(0, real.indexOf("\ntest("));
      const helpers = [
        part(real, "const TREE_BASE", "\n"),
        part(real, "const owedWait", "\n})\n"),
        part(real, "const answerWith", "\n}\n"),
        part(real, "const SINCE", "\n"),
      ].join("");
      writeFileSync(join(dir, "hooks", "notify.test.tsx"), header + "\n" + helpers + PANE_TESTS);
      const r = spawnSync("claude", ["plugin", "test", dir], { encoding: "utf8" });
      expect(r.error).toBeUndefined();
      expect(r.stdout + r.stderr, "the pane tests").not.toMatch(/\(fail\)/);
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
