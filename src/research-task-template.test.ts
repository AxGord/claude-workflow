import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { Engine } from "./engine.js";
import { Executor, type ExecContext } from "./executor.js";
import { Loader } from "./loader.js";
import { codexPathErrors } from "./model-table.js";
import { Pool } from "./pool.js";
import { projectModelTable } from "./project-settings.js";
import { parseCuratorConfig } from "./curator.js";
import { hygieneFindings } from "./curator-counts.js";
import { addQueueLine, parseQueue, pickQueue } from "./queue.js";
import { InMemoryStorage } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

// The bundled research flow: a project adopts it by `extends: research-task`, its stages run on Claude or on Codex
// (a fake launcher here), and a `codex:` row on a stage with no Codex path is refused at load.
const root = path.join(import.meta.dirname, "..");
const scratch: string[] = [];
const logDirs: string[] = [];

// The agents' files live under the shell's /tmp, which is not node's "/tmp" on Windows: reach them through `sh`.
function sh(script: string, file: string, input?: string): string {
  return execFileSync("sh", ["-c", script, "sh", file], { encoding: "utf8", input });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const dir of logDirs.splice(0)) sh('rm -rf "$1"', dir);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-research-")));
  scratch.push(dir);
  return dir;
}

function report(rows = 2, asked = 2): string {
  const table = ["| a | b |", "|---|---|", ...Array.from({ length: rows }, () => "| 1 | 2 |")];
  return [
    "## Question check",
    "same-question: yes",
    "the question",
    "## Asks",
    `- the things | section: Findings | count: ${asked}`,
    "## Findings",
    ...table,
    "## For the parent",
    "none",
    "## For the user",
    ...[1, 2, 3, 4, 5, 6].flatMap(n => [`### ${n}. part`, "text"]),
    "",
  ].join("\n");
}

const OK = "verdict: OK\nright-question: yes\n";
const FIXES = "verdict: FIXES\nright-question: yes\n## Fixes\n1. the number\n";

const codexRow = (model: string) => ({
  "1-10": { model, effort: "high", account: "fixture", fallback: "opus high" },
});

interface Options {
  executor?: "codex" | "claude";
}

async function fixture({ executor = "claude" }: Options = {}) {
  const dir = tmp();
  const task = path.basename(dir);
  logDirs.push(`/tmp/wf-batch-logs/${task}`);
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  const settings = path.join(repo, ".claude", "workflows");
  fs.mkdirSync(settings, { recursive: true });
  fs.writeFileSync(
    path.join(settings, "settings.local.yaml"),
    JSON.stringify({
      codex: { accounts: { fixture: path.join(dir, "account") }, on_failure: "claude" },
      ...(executor === "codex" && {
        model_table: {
          "research-task": {
            investigate: codexRow("codex:fixture-investigate"),
            verify: codexRow("codex:fixture-verify"),
          },
        },
      }),
    }),
  );
  git(repo, "add", ".claude");
  git(repo, "commit", "-qm", "fixture settings");

  const queue = path.join(dir, "queue", "queue.yaml");
  fs.mkdirSync(path.dirname(queue));
  fs.writeFileSync(
    queue,
    `batch_size: 1
tasks:
  - id: ${task}
    status: pending
    repo: ${repo}
    workflow: research-task
    difficulty: 5
    kind: research
    executor: ${executor}
    text: Answer the question.
`,
  );
  const [picked] = (await pickQueue(queue)).admitted;

  const scripts = path.join(dir, "scripts");
  const events = path.join(dir, "events");
  fs.mkdirSync(scripts);
  fs.writeFileSync(
    path.join(scripts, "wf-queue"),
    `#!/bin/sh
printf 'queue %s\\n' "$*" >> "$FIXTURE_EVENTS"
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(dir, "report.md"), `the launcher's chatter\n${report()}`);
  fs.writeFileSync(path.join(dir, "verify.md"), `chatter\n${OK}`);
  fs.writeFileSync(
    path.join(scripts, "wf-codex"),
    `#!/bin/sh
set -eu
case "$1" in --failure-mode) echo claude; exit 0;; esac
while [ $# -gt 0 ]; do
  case "$1" in
    --last-message) last=$2;;
    --result) result=$2;;
    --model) model=$2;;
    --agent-type) agent_type=$2;;
  esac
  shift 2
done
stage=$(basename "$last" .last.md)
printf '%s %s %s\\n' "$stage" "$agent_type" "$model" >> "$FIXTURE_EVENTS"
if [ -f "$FIXTURE_EVENTS.$stage-fails" ]; then echo "crashed" >&2; exit 1; fi
case "$stage" in
  codex-investigate) cat "$FIXTURE_DIR/report.md" > "$last";;
  codex-verify) cat "$FIXTURE_DIR/verify.md" > "$last";;
  *) exit 2;;
esac
printf '{"account":"fixture","model":"%s"}\\n' "$model" > "$result"
echo 17
`,
    { mode: 0o755 },
  );

  class FixtureExecutor extends Executor {
    override execute(state: StateDefinition, vars: Record<string, unknown>, ctx?: ExecContext) {
      return super.execute(
        {
          ...state,
          env: { ...state.env, WF_PLUGIN_ROOT: dir, FIXTURE_EVENTS: events, FIXTURE_DIR: dir },
        },
        vars,
        ctx && { ...ctx, onDetached: undefined },
      );
    }
  }
  const storage = new InMemoryStorage();
  const empty = path.join(dir, "global");
  fs.mkdirSync(empty);
  const engine = new Engine(
    storage,
    new Loader(path.join(root, "templates"), empty, null),
    new FixtureExecutor(new Pool(path.join(dir, "pool")), path.join(dir, "runs")),
  );
  const { sessionId } = await engine.start(
    "research-task",
    undefined,
    undefined,
    picked.repo,
    undefined,
    {
      task: picked.id,
      executor: picked.executor!,
      difficulty: String(picked.difficulty),
      queue_file: queue,
    },
  );
  const worktree = path.join(dir, ".wt", "repo", task);
  const log = (name: string) => fs.readFileSync(`${worktree}.log/${name}`, "utf8");
  return {
    task,
    worktree,
    log,
    flag: (stage: string) => fs.writeFileSync(`${events}.codex-${stage}-fails`, ""),
    move: (route: string) => engine.transition(sessionId, route),
    events: () => (fs.existsSync(events) ? fs.readFileSync(events, "utf8").trim().split("\n") : []),
    write: (name: "report.md" | "verify.md", text: string) => {
      sh('mkdir -p "$(dirname "$1")" && cat > "$1"', `/tmp/wf-batch-logs/${task}/${name}`, text);
    },
  };
}

describe("research-task on Claude", () => {
  it("investigates, checks the shape, verifies, closes the line and presents the report", async () => {
    const f = await fixture();
    const investigate = await f.move("prepare");
    expect(investigate.currentStateName).toBe("investigate");
    expect(investigate.prompt).toContain('subagent_type: "workflow:recon"');
    expect(investigate.prompt).toMatch(/model\s+sonnet, effort high/);
    expect(investigate.prompt).toContain(`/tmp/wf-batch-logs/${f.task}/report.md`);
    expect(git(f.worktree, "rev-parse", "HEAD")).toBe(f.log("pinned.txt").trim());

    f.write("report.md", report());
    const verify = await f.move("done");
    expect(verify.currentStateName).toBe("verify");
    expect(verify.prompt).toContain('subagent_type: "workflow:reviewer"');
    expect(f.log("report.md")).toBe(report());

    f.write("verify.md", OK);
    const present = await f.move("done");
    expect(present.currentStateName).toBe("present");
    expect(present.prompt).toMatch(
      new RegExp(`REPORT task=${f.task} session=\\S+ see=.*present\\.md`),
    );
    expect(f.log("present.md")).toContain("verdict: OK");
    expect(f.events().join("\n")).toContain(`--done ${f.task}`);
    expect(fs.existsSync(f.worktree)).toBe(false);
    expect((await f.move("done")).currentStateName).toBe("(completed)");
  });

  it("reruns the investigator on a report without its shape or its asked-for rows, and gives up after the tries", async () => {
    const f = await fixture();
    await f.move("prepare");
    for (const bad of ["no heading\n", report(1, 2), report().replace("## Asks", "## Other")]) {
      f.write("report.md", bad);
      const again = await f.move("done");
      expect(again.currentStateName).toBe("investigate");
      expect(f.log("check.txt")).toMatch(/^REPORT SHAPE:/);
    }
    f.write("report.md", "no heading\n");
    expect((await f.move("done")).currentStateName).toBe("blocked");
  });

  it("runs one fix round on FIXES and closes on the second one, with the verdict kept", async () => {
    const f = await fixture();
    await f.move("prepare");
    f.write("report.md", report());
    await f.move("done");
    f.write("verify.md", FIXES);
    const fix = await f.move("done");
    expect(fix.currentStateName).toBe("investigate");
    expect(f.log("verify.md")).toContain("verdict: FIXES");
    f.write("report.md", report());
    expect((await f.move("done")).currentStateName).toBe("verify");
    f.write("verify.md", FIXES);
    expect((await f.move("done")).currentStateName).toBe("present");
    expect(f.log("present.md")).toContain("verdict: FIXES");
  });

  it("reruns a verifier whose file is missing or has no verdict line", async () => {
    const f = await fixture();
    await f.move("prepare");
    f.write("report.md", report());
    await f.move("done");
    expect((await f.move("done")).currentStateName).toBe("verify");
    f.write("verify.md", "looks fine\n");
    expect((await f.move("done")).currentStateName).toBe("verify");
  });

  it.each(["verdict: OK\n", "verdict: OK\nright-question: maybe\n"])(
    "reruns a verifier that does not answer the right-question line: %j",
    async verdict => {
      const f = await fixture();
      await f.move("prepare");
      f.write("report.md", report());
      await f.move("done");
      f.write("verify.md", verdict);
      expect((await f.move("done")).currentStateName).toBe("verify");
    },
  );

  it("reruns the investigator on `## Asks` after `## For the parent`", async () => {
    const f = await fixture();
    await f.move("prepare");
    const asks = "## Asks\n- the things | section: Findings | count: 2\n";
    const swapped = report().replace(asks, "").replace("## For the user", `${asks}## For the user`);
    f.write("report.md", swapped);
    expect((await f.move("done")).currentStateName).toBe("investigate");
    expect(f.log("check.txt")).toContain("`## Asks` must come before `## For the parent`");
  });
});

describe("research-task on Codex", () => {
  it("runs investigate and verify through wf-codex as read-only agent types, with no agent spawn", async () => {
    const f = await fixture({ executor: "codex" });
    const present = await f.move("prepare");
    expect(present.currentStateName).toBe("present");
    expect(f.events().slice(0, 2)).toEqual([
      "codex-investigate workflow:recon codex:fixture-investigate",
      "codex-verify workflow:reviewer codex:fixture-verify",
    ]);
    // the launcher's chatter before the report and the verdict is cut off
    expect(f.log("report.md")).toBe(report());
    expect(f.log("verify.md")).toBe(OK);
  });

  it("falls back to the Claude investigator, on the row's fallback, when the Codex run fails", async () => {
    const f = await fixture({ executor: "codex" });
    f.flag("investigate");
    const spawn = await f.move("prepare");
    expect(spawn.currentStateName).toBe("investigate");
    expect(spawn.prompt).toMatch(/model\s+opus, effort high/);
  });

  it("falls back to the Claude verifier when the Codex verify fails", async () => {
    const f = await fixture({ executor: "codex" });
    f.flag("verify");
    const spawn = await f.move("prepare");
    expect(spawn.currentStateName).toBe("verify");
    expect(spawn.prompt).toMatch(/model\s+opus, effort high/);
    f.write("verify.md", OK);
    expect((await f.move("done")).currentStateName).toBe("present");
  });

  it("waits out a limit with batch-task's own wait command", () => {
    const wait = (name: string): string =>
      (
        parse(fs.readFileSync(path.join(root, "templates", `${name}.yaml`), "utf8")) as {
          states: { codex_wait: { command: string } };
        }
      ).states.codex_wait.command;
    expect(wait("research-task")).toBe(wait("batch-task"));
  });
});

describe("kind: research routing", () => {
  async function routed(files: Record<string, string>) {
    const dir = tmp();
    const repo = path.join(dir, "repo");
    const workflows = path.join(repo, ".claude", "workflows");
    fs.mkdirSync(workflows, { recursive: true });
    for (const [file, text] of Object.entries(files))
      fs.writeFileSync(path.join(workflows, file), text);
    const queue = path.join(dir, "queue.yaml");
    fs.writeFileSync(
      queue,
      `batch_size: 1\ntasks:\n  - id: R\n    status: pending\n    repo: ${repo}\n    kind: research\n    difficulty: 3\n    text: Ask.\n`,
    );
    return (await pickQueue(queue, { dryRun: true })).admitted[0].workflow;
  }
  const heir = (name: string, base = "research-task") => `name: ${name}\nextends: ${base}\n`;

  it.each([
    ["no workflow file", {}, undefined],
    [
      "the project's own research-task",
      { "research-task.yaml": "name: research-task\n" },
      "research-task",
    ],
    ["a file extending research-task", { "study.yaml": heir("study") }, "study"],
    [
      "a file extending research-task under its own name",
      { "x.yml": heir("research-task") },
      "research-task",
    ],
    ["a chain through another heir", { "a.yaml": heir("a", "b"), "b.yaml": heir("b") }, undefined],
    ["an unrelated workflow", { "w.yaml": heir("w", "batch-task") }, undefined],
  ])("with %s the line runs %j", async (_, files, expected) => {
    expect(await routed(files as Record<string, string>)).toBe(expected);
  });

  it("does not choose between two heirs", async () => {
    expect(await routed({ "a.yaml": heir("a"), "b.yaml": heir("b") })).toBeUndefined();
  });

  it("says which files compete when a research line is added under two heirs", async () => {
    const dir = tmp();
    const workflows = path.join(dir, ".claude", "workflows");
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, "a.yaml"), heir("a"));
    fs.writeFileSync(path.join(workflows, "b.yaml"), heir("b"));
    const queue = path.join(dir, "queue.yaml");
    fs.writeFileSync(queue, "batch_size: 1\ntasks: []\n");
    const added = await addQueueLine(queue, {
      id: "R",
      status: "pending",
      kind: "research",
      difficulty: 3,
      repo: dir,
      text: "Ask.",
    });
    expect(added.warnings.join("\n")).toContain("a, b all extend research-task");
  });

  it("passes the curator's hygiene check through an heir", () => {
    const dir = tmp();
    const workflows = path.join(dir, ".claude", "workflows");
    fs.mkdirSync(workflows, { recursive: true });
    const queue = parseQueue(
      [
        "batch_size: 1",
        "tasks:",
        "  - {id: NONE, status: pending, difficulty: 3, kind: research, touches: [a], text: one}",
        "  - {id: NAMED, status: pending, difficulty: 3, kind: research, workflow: study, touches: [b], text: two}",
      ].join("\n"),
      path.join(dir, "queue.yaml"),
    );
    const job = parseCuratorConfig("jobs:\n  hygiene:\n    require: [touches]\n", "c.yaml", dir)
      .jobs[0];
    const flagged = () =>
      hygieneFindings(queue, job, dir, new Set())
        .filter(f => f.check === "research")
        .map(f => f.id);
    expect(flagged()).toEqual(["NONE", "NAMED"]);
    fs.writeFileSync(path.join(workflows, "study.yaml"), heir("study"));
    expect(flagged()).toEqual([]);
  });
});

describe("a codex row on a stage with no Codex path", () => {
  const spawn = {
    prompt: "model {{context.model_look}}, effort {{context.effort_look}}",
    transitions: { done: "end" },
  };
  const probe = {
    type: "exec",
    command: 'case "$M" in codex:*) exit 10;; esac',
    env: { M: "{{context.model_look}}" },
    cases: { "10": "hand" },
    default: "look",
  };
  const workflow = (states: object, initial: string) => ({
    name: "w",
    description: "w",
    initial,
    model_table: {
      stages: {
        execute: { "1-10": "sonnet high" },
        look: codexRow("codex:fixture-look"),
      },
    },
    states: { ...states, end: { terminal: true, outcome: "complete", prompt: "end" } },
  });
  const load = (states: object, initial = "route") => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "w.yaml"), JSON.stringify(workflow(states, initial)));
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
    return { names: new Loader(null, dir, null).names(), errors: errors.join("\n") };
  };

  it("refuses the workflow at load when its only route is the Agent spawn", () => {
    const { names, errors } = load({ look: spawn }, "look");
    expect(names).not.toContain("w");
    expect(errors).toContain('model_table stage "look": a codex: row');
  });

  it("refuses it when an exec only probes the model and nothing runs Codex", () => {
    const { names, errors } = load({ look: spawn, route: { ...probe, cases: { "10": "look" } } });
    expect(names).not.toContain("w");
    expect(errors).toContain('model_table stage "look": a codex: row');
  });

  const handOver = {
    type: "exec",
    command: "true",
    context_set: { codex_stage: "look" },
    on_success: "run",
    on_error: "end",
  };
  const run = {
    type: "exec",
    command: '"$WF_PLUGIN_ROOT/scripts/wf-codex"',
    on_success: "end",
    on_error: "end",
  };

  it("refuses a stage handed over in a workflow with no Codex run", () => {
    const { names } = load({
      look: spawn,
      route: probe,
      hand: handOver,
      run: { ...run, command: "true" },
    });
    expect(names).not.toContain("w");
  });

  it("refuses a Codex path nothing leads to", () => {
    const { names } = load({ look: spawn, route: probe, hand: handOver, run }, "look");
    expect(names).not.toContain("w");
  });

  it("loads it when a probe sends the model to a hand-over and a Codex run before the prompt", () => {
    const { names, errors } = load({ look: spawn, route: probe, hand: handOver, run });
    expect(errors).toBe("");
    expect(names).toContain("w");
  });

  it("names the review stage for a codex review class", () => {
    const states = { review: { prompt: "model {{context.review_model}}", transitions: {} } };
    expect(
      codexPathErrors(
        { initial: "review", states },
        {},
        { light: { model: "codex:x", effort: "high" } },
      ),
    ).toEqual([expect.stringContaining('stage "review"')]);
  });

  it("leaves alone a row on a stage no prompt spawns", () => {
    const { errors } = load({ look: { prompt: "look", transitions: { done: "end" } } }, "look");
    expect(errors).toBe("");
  });

  it("refuses a settings row on research-task's execute stage and takes one on investigate", () => {
    const loader = new Loader(path.join(root, "templates"), tmp(), null);
    const wf = loader.get("research-task");
    const project = (stage: string) => {
      const dir = tmp();
      fs.mkdirSync(path.join(dir, ".claude", "workflows"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".claude", "workflows", "settings.yaml"),
        JSON.stringify({ model_table: { "research-task": { [stage]: codexRow("codex:x") } } }),
      );
      return () => projectModelTable(dir, "research-task", wf.model_table!, wf);
    };
    expect(project("execute")).toThrow(/stage "execute": a codex: row/);
    expect(project("investigate")).not.toThrow();
    expect(project("verify")).not.toThrow();
  });
});
