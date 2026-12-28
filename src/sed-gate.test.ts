// The forms of a `sed` call, by what Claude Code 2.1.358 did with each on a file of a `.claude` folder: one it
// asks the user about is denied, one it runs is left alone. The hook itself is run in
// sed-dollar-claude-dir.test.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { splitSegments } from "./pool-gate.js";
import { decideSedQuestion } from "./sed-gate.js";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-sed-gate-")));
/** A path as a shell command of any OS spells it. */
const posix = (...parts: string[]): string => path.join(...parts).replaceAll("\\", "/");
const home = posix(tmp, "home");
const project = posix(tmp, "project");
/** `projects` of the configuration directory is a symlink into `~/.claude`. */
const dir = posix(home, ".claude-personal", "projects", "slug");
const F = `${dir}/b.txt`;

beforeAll(() => {
  const real = path.join(home, ".claude", "projects");
  fs.mkdirSync(path.join(real, "slug"), { recursive: true });
  fs.writeFileSync(path.join(real, "slug", "b.txt"), "1\n2\n");
  fs.mkdirSync(path.join(home, ".claude-personal"), { recursive: true });
  fs.symlinkSync(real, path.join(home, ".claude-personal", "projects"), "junction");
  fs.mkdirSync(path.join(project, ".claude", "worktrees", "w", ".claude"), { recursive: true });
  fs.mkdirSync(path.join(project, "plain"));
  fs.symlinkSync(path.join(project, "plain"), path.join(project, ".claude", "out"), "junction");
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const decide = (command: string) =>
  decideSedQuestion({ tool_name: "Bash", tool_input: { command }, cwd: project }, { HOME: home })
    ?.permissionDecision;

/** The commands of `list` with the words `F` and `D` replaced (`$F` stays a variable). */
const rows = (list: string[]) =>
  list.map(row => row.replace(/(?<![$\w{-])F\b(?!=)/g, F).replace(/(?<![$\w{-])D\b(?!=)/g, dir));

describe("sed gate: a script Claude Code does not take for read-only", () => {
  it.each(
    rows([
      "sed -n '$p' F",
      "sed -n '420,$p' F",
      "sed -n '/^420$/,$p' F",
      "sed -n '/420/p' F",
      "sed -n '1,/^3$/p' F",
      "sed -n '$=' F",
      "sed '1,498d' F",
      "sed 's/^4/x/' F",
      "sed -n '499{p;q;}' F",
      "sed -n '1,3!p' F",
      "sed 2q F",
      "sed -n '1p;' F",
      "sed -n ';1p' F",
      "sed -n '1 p' F",
      "sed '1p' F",
      "sed -n -e '2p' F",
      "sed -ne '1p' F",
      "sed -n -E -e '1p' F",
      "sed --expression='$p' -n F",
      "sed -n -f script.sed F",
      "sed -s -n '1p' F",
      "sed -n -u '1p' F",
      "sed -n '$p' -- F",
    ]),
  )("is denied: %s", command => {
    expect(decide(command)).toBe("deny");
  });

  it.each(
    rows([
      "sed -n p F",
      "sed -n 1,3p F",
      "sed -n '1p;3p' F",
      "sed -n '1p; 3p' F",
      "sed -n ' 1p ' F",
      "sed -nE '1p' F",
      "sed -n -r '1p' F",
      "sed --quiet '1p' F",
      "sed '' F",
      "sed -n '' F",
      "sed -n -- '2p' F",
      "sed -n '$p' < F",
      "cat F | sed -n '$p'",
      "sed 's/1/x/' < F",
      "sed -n '$p'",
    ]),
  )("is left alone, Claude Code runs it: %s", command => {
    expect(decide(command)).toBeUndefined();
  });

  it.each(
    rows([
      "sed -i '$d' F",
      "sed -i.bak '$d' F",
      "sed -ni '$p' F",
      "sed -I '' '$d' F",
      "sed --in-place '$d' F",
      "sed -n '$p' F > F",
      "sed -n '$p' F >> F",
    ]),
  )("a real edit keeps its question: %s", command => {
    expect(decide(command)).toBeUndefined();
  });
});

describe("sed gate: variables and expansions", () => {
  it.each(
    rows([
      "F=F; sed -n '$p' $F",
      "F=F && sed -n '$p' \"$F\"",
      "export F=F; sed -n '$p' ${F}",
      "D=D; sed -n '$p' $D/b.txt",
      "S='$p'; sed -n \"$S\" F",
      'F=F; L=$(grep -n x $F | cut -d: -f1); sed -n "$L,\\$p" $F | head -c 28000',
      "sed -n \"$(grep -c '' F),\\$p\" F",
      "N=$(grep -c '' F); sed -n \"/$N/p\" F",
      "N=$(grep -c '' F); sed -n \"$N,+1p\" F",
      'sed -n "1,$((1+2))p" F',
    ]),
  )("is denied: %s", command => {
    expect(decide(command)).toBe("deny");
  });

  it.each(
    rows([
      'L=3; sed -n "${L}p" F',
      "sed -n \"$(grep -c '' F)p\" F",
      "N=`grep -c '' F`; sed -n \"$N,${N}p\" F",
      'N=$(echo 2p); sed -n "$N" F',
      'sed -n "$UNSET_PROBE" F',
      // the file is only known when the command runs
      "for f in F; do sed -n '$p' \"$f\"; done",
      "F=$(ls F); sed -n '$p' $F",
      "ls F | while read f; do sed -n '$p' \"$f\"; done",
      "sed -n '$p' $CLAUDE_CONFIG_DIR/b.txt",
    ]),
  )("is left alone: %s", command => {
    expect(decide(command)).toBeUndefined();
  });

  it("a variable set again by a value only the run knows is forgotten", () => {
    expect(decide(`F=${F}; F=$(mktemp); sed -n '$p' $F`)).toBeUndefined();
    expect(decide(`F=${F}; read F; sed -n '$p' $F`)).toBeUndefined();
  });
});

describe("sed gate: how the call and the path are written", () => {
  it.each(
    rows([
      "sed -n '$p' 'F'",
      "sed -n '$p' ~/.claude/projects/slug/b.txt",
      "sed -n '$p' $HOME/.claude/projects/slug/b.txt",
      "F=~/.claude/projects/slug/b.txt; sed -n '$p' $F",
      "cd D && sed -n '$p' b.txt",
      "LC_ALL=C sed -n '$p' F",
      "env sed -n '$p' F",
      "command sed -n '$p' F",
      "nohup sed -n '$p' F",
      "time sed -n '$p' F",
      "if true; then sed -n '$p' F; fi",
      "sed -n '$p' F || true",
      "sed -n '$p' F | head -c 5",
      "sed -n '$p' F 2>/dev/null",
      "sed -n '$p' F > out.txt",
      "sed -n '$p' plain/x.txt F",
      "cat <<EOF\nx\nEOF\nsed -n '$p' F",
      "sed -n '$p' .claude/out/x.txt",
      "sed -n '$p' .claude/worktrees/w/.claude/x.txt",
    ]),
  )("is denied: %s", command => {
    expect(decide(command)).toBe("deny");
  });

  it.each(
    rows([
      "sed -n '$p' plain/x.txt",
      "sed -n '$p' .claude/worktrees/w/x.txt",
      "sed -n '$p' .claude-plugin/plugin.json",
      "cd plain && sed -n '$p' x.txt",
      "/usr/bin/sed -n '$p' F",
      "awk '/^2$/,0' F",
      "perl -ne 'print if $. >= 2' F",
      "python3 -c 'print(open(\"F\").read())'",
      "grep -n '2$' F",
      "echo \"sed -n '$p' F\"",
      "cat <<EOF > notes.txt\nsed -n '$p' F\nEOF",
      "sed -n '$p' 'F",
    ]),
  )("is left alone: %s", command => {
    expect(decide(command)).toBeUndefined();
  });

  it("names the file and what to use instead", () => {
    const out = decideSedQuestion(
      { tool_name: "Bash", tool_input: { command: `sed -n '$p' ${F}` }, cwd: project },
      { HOME: home },
    );
    expect(out?.permissionDecisionReason).toContain(path.resolve(F));
    expect(out?.permissionDecisionReason).toMatch(/Read tool/);
    expect(out?.permissionDecisionReason).toContain("tail -n +N");
  });

  it("judges a Bash command only", () => {
    expect(
      decideSedQuestion({ tool_name: "Read", tool_input: { file_path: F } }, {}),
    ).toBeUndefined();
  });
});

describe("shell reader: the parts of a word the shell expands", () => {
  const spans = (command: string) =>
    splitSegments(command)![0].words.map(w =>
      (w.expansions ?? []).map(e => [w.value.slice(e.start, e.end), e.name]),
    );

  it("marks variables and substitutions, not quoted or escaped text", () => {
    expect(spans(`sed "$L,\\$p" '$a' \\$b \${c}/x "$(d)" \`e\` $((1+2))`)).toEqual([
      [],
      [["$L", "L"]],
      [],
      [],
      [["${c}", "c"]],
      [["$(d)", undefined]],
      [["`e`", undefined]],
      [],
    ]);
  });
});
