import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// The window − / + buttons of the plan pane answer with a toast, and `$.ui.toast` shows one short line.
// The toast the pane raises must hold no newline. The pane runs only under `claude plugin test`
// (hooks/plan-pane.test.tsx holds its harness), so this copies that file to a scratch folder with the
// toast tests below appended, runs it there and reads which of them failed.
// Without `claude` on PATH (CI, the clean check:ci environment) the pane tests are skipped, as scripts/test-pane.sh skips them.
const hasClaude = spawnSync("claude", ["--version"], { encoding: "utf8" }).status === 0;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const TOAST_TESTS = `
const TOAST_RESERVED = 'batch_size 2 → 3  # owner, plan pane'

test('REPRO-TOAST window +, dispatcher woken: the toast holds no newline', async ($, on) => {
  engine(on, true)
  const nudge = 'note: batch_size 2 → 3; dispatcher session S1 (a @ collect) holds this queue and picks only on a land; a pick would admit 1 line(s) now: SendMessage({ to: "agent-9", message: "lines added" }) (\`refill\` at collect).'
  wfQueue = () => ({ exitCode: 0, stdout: TOAST_RESERVED + '\\n' + nudge + '\\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'window-inc' })
  console.log('TOAST-WOKEN ' + JSON.stringify(toasts))
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).not.toContain('\\n')
  await ui.unmount()
})

test('REPRO-TOAST window +, no dispatcher to wake: the toast holds no newline', async ($, on) => {
  engine(on, true)
  wfQueue = () => ({ exitCode: 0, stdout: TOAST_RESERVED + '\\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'window-inc' })
  console.log('TOAST-LAND ' + JSON.stringify(toasts))
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).not.toContain('\\n')
  await ui.unmount()
})

test('REPRO-TOAST window +, wf-queue fails: the toast holds no newline', async ($, on) => {
  engine(on, true)
  wfQueue = () => ({ exitCode: 1, stdout: '', stderr: 'wf-queue: refused\\nsecond line\\n' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'window-inc' })
  console.log('TOAST-ERROR ' + JSON.stringify(toasts))
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).not.toContain('\\n')
  await ui.unmount()
})
`;

it.skipIf(!hasClaude)(
  "the window button's toast is one line: no newline, on the grown-window paths and the error path",
  () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wf-toast-repro."));
    try {
      for (const d of [".claude-plugin", "hooks", "types"])
        fs.cpSync(path.join(root, d), path.join(scratch, d), { recursive: true });
      const file = path.join(scratch, "hooks", "plan-pane.test.tsx");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8") + TOAST_TESTS);
      const res = spawnSync("claude", ["plugin", "test", scratch], {
        encoding: "utf8",
        timeout: 120_000,
      });
      const out = `${res.stdout}${res.stderr}`;
      // the toasts themselves, as the appended tests logged them: no reliance on how the runner prints a test's name
      const logged = (tag: string): string[] | undefined => {
        const line = out.split("\n").find(l => l.includes(`${tag} [`));
        return line === undefined
          ? undefined
          : (JSON.parse(line.slice(line.indexOf(`${tag} [`) + tag.length + 1)) as string[]);
      };
      for (const tag of ["TOAST-WOKEN", "TOAST-LAND", "TOAST-ERROR"]) {
        const toasts = logged(tag);
        expect(toasts, `the pane test run did not log ${tag}:\n${out.slice(-2000)}`).toBeDefined();
        expect(toasts).toHaveLength(1);
        // the width is the plan pane's TOAST_WIDTH
        expect(toasts?.[0]).not.toContain("\n");
        expect(toasts?.[0]?.length).toBeLessThanOrEqual(32);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  },
  150_000,
);
