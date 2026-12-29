// Claude Code takes few `sed` scripts for read-only: with `-n`, line prints (`p`, `3p`, `1,5p`, joined by
// `;`), and the empty script. Any other script on a file operand makes the file an edit target, and a path that
// resolves into a `.claude` folder is then a "sensitive file": the person is asked in every mode, no allow rule
// helps, and the agent stands until they answer. Claude Code itself saves long outputs there. This gate denies
// such a call at once and names what runs. It never allows, and leaves a real edit (`-i`, a redirect into a
// `.claude` file) its question.
//
// The command is read as Claude Code was seen to read it: variables assigned in the same command, `~` and
// `$HOME` are followed; a path or a whole script that only the run can tell is not.
import path from "node:path";
import { canon, resolveIn } from "./path-canon.js";
import { commandOf, splitSegments, type Segment, type Word } from "./pool-gate.js";
import { splitRedirects, stripHeredocs } from "./trust-write-gate.js";

export interface SedPayload {
  readonly tool_name?: unknown;
  readonly tool_input?: Record<string, unknown>;
  readonly cwd?: string;
}

export interface SedDecision {
  readonly permissionDecision: "deny";
  readonly permissionDecisionReason: string;
}

/** The values the command itself sets (and `HOME`), by variable name. */
export type Variables = Map<string, string>;

interface Read {
  /** The word as the shell would pass it; an expansion only the run can tell reads as `stand` (`1`). */
  readonly text: string;
  readonly known: boolean;
  /** Whether nothing but such expansions makes the word. */
  readonly opaque: boolean;
}

const ASSIGNMENT = /^([A-Za-z_]\w*)=/;
const DECLARERS = new Set(["export", "local", "readonly", "declare", "typeset"]);
const LINE_PRINT = /^(?:\d+(?:,\d+)?)?p$/;
const LONG_QUIET = new Set(["--quiet", "--silent"]);
const LONG_READING = new Set(["--regexp-extended", "--zero-terminated", "--posix"]);

/** The word from `from` of its value on, its variables replaced by what `vars` holds. */
export function read(word: Word, command: string, vars: Variables, from = 0, stand = "1"): Read {
  const value = word.value;
  let text = "";
  let at = from;
  let known = true;
  let written = false;
  for (const e of word.expansions ?? []) {
    if (e.start < at) continue;
    const literal = value.slice(at, e.start);
    const to = e.name === undefined ? undefined : vars.get(e.name);
    text += literal + (to ?? stand);
    written ||= literal !== "" || to !== undefined;
    known &&= to !== undefined;
    at = e.end;
  }
  text += value.slice(at);
  written ||= at < value.length || value.length === from;
  // `~` expands only where it was written unquoted: at the start of a word or of an assigned value.
  const raw = command.slice(word.start, word.end);
  const home = vars.get("HOME");
  if (home !== undefined && raw.slice(from).startsWith("~") && /^~(?=\/|$)/.test(text))
    text = home + text.slice(1);
  return { text, known, opaque: !written };
}

/** Takes the assignments of a segment that only assigns (`F=x`, `export F=x`, `for f in …`, `read f`). */
export function assign(seg: Segment, command: string, vars: Variables): void {
  const words = commandOf(seg).words;
  const name = words[0]?.value;
  if (name === "for" || name === "read") {
    for (const w of name === "for" ? words.slice(1, 2) : words.slice(1)) vars.delete(w.value);
    return;
  }
  if (name !== undefined && !DECLARERS.has(name)) return;
  for (const w of name === undefined ? seg.words : words.slice(1)) {
    const m = ASSIGNMENT.exec(w.value);
    if (!m) continue;
    const value = read(w, command, vars, m[0].length);
    if (value.known) vars.set(m[1], value.text);
    else vars.delete(m[1]);
  }
}

/** A segment's arguments and the files its redirects write; a quoted `<` or `>` is no redirect. */
export function redirectsOf(seg: Segment, command: string): { args: Word[]; targets: Word[] } {
  const values = seg.words.map((w, i) => {
    const raw = command.slice(w.start, w.end);
    const redirect = raw.search(/[<>]/);
    const quote = raw.search(/['"\\]/);
    return redirect >= 0 && (quote < 0 || redirect < quote) ? w.value : `\0${i}`;
  });
  const { words, targets } = splitRedirects(values);
  // A part split off a redirect word has no span of its own.
  const word = (v: string): Word =>
    v.startsWith("\0") ? seg.words[Number(v.slice(1))] : { value: v, start: 0, end: 0 };
  return { args: words.map(word), targets: targets.map(word) };
}

/**
 * Whether the written path or the one it resolves to is in a `.claude` folder; Claude Code's own
 * worktrees under `.claude/worktrees/` are none.
 */
function sensitive(file: string): boolean {
  return [file, canon(file)].some(p => {
    const parts = p.toLowerCase().split(/[\\/]/);
    return parts.some((part, i) => part === ".claude" && parts[i + 1] !== "worktrees");
  });
}

/** The file operands of a `sed` call whose script Claude Code does not take for read-only. */
function askingFiles(args: readonly Word[], command: string, vars: Variables): Word[] {
  let quiet = false;
  let other = false;
  let scripted = false;
  let flags = true;
  const operands: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i].value;
    if (!flags || !a.startsWith("-") || a === "-") operands.push(args[i]);
    else if (a === "--") flags = false;
    else if (a.startsWith("--")) {
      if (a.startsWith("--in-place")) return [];
      if (LONG_QUIET.has(a)) quiet = true;
      else if (!LONG_READING.has(a)) {
        other = true;
        const source = /^--(?:expression|file)(=?)/.exec(a);
        scripted ||= source !== null;
        if (source && source[1] === "") i++;
      }
    } else {
      for (let k = 1; k < a.length; k++) {
        const c = a[k];
        if (c === "n") quiet = true;
        else if (c === "i" || c === "I") return [];
        else if (c !== "E" && c !== "r" && c !== "z") {
          other = true;
          if (c !== "e" && c !== "f") continue;
          scripted = true;
          if (k === a.length - 1) i++;
          break;
        }
      }
    }
  }
  const script = scripted ? undefined : operands.shift();
  // Any other option is a question whatever the script is.
  if (other) return operands;
  if (script === undefined) return [];
  const { text, opaque } = read(script, command, vars);
  if (opaque || text === "") return [];
  return quiet && text.split(";").every(p => LINE_PRINT.test(p.trim())) ? [] : operands;
}

function reason(file: string): string {
  return (
    `Claude Code does not take this \`sed\` script for read-only and ${file} is in a \`.claude\` folder, ` +
    "so it would ask the user for permission to edit a sensitive file, and the call would wait for their answer. " +
    "Use the Read tool with `offset` / `limit`, or `tail -n +N <file>` (from line N), `tail -n N <file>` " +
    "(the last N lines) or `sed -n 'N,Mp' <file>` (numbers only). To search, use Grep or `grep -n`; to " +
    "rewrite the text, give `sed` the file on stdin (`sed 's/a/b/' < <file>`)."
  );
}

/** `deny` for a Bash call that would raise the question, undefined for every other call. */
export function decideSedQuestion(
  payload: SedPayload,
  env: NodeJS.ProcessEnv = process.env,
): SedDecision | undefined {
  const command = payload.tool_name === "Bash" ? payload.tool_input?.command : undefined;
  if (typeof command !== "string") return undefined;
  const { plain } = stripHeredocs(command);
  const vars: Variables = new Map();
  const home = env.HOME ?? env.USERPROFILE;
  if (home) vars.set("HOME", home);
  let cwd = path.resolve(payload.cwd ?? process.cwd());
  for (const seg of splitSegments(plain) ?? []) {
    const { args, targets } = redirectsOf(seg, plain);
    const words = commandOf({ words: args, op: seg.op }).words;
    const name = words[0]?.value;
    if (name === "cd" || name === "pushd") {
      const to = words.slice(1).find(w => !w.value.startsWith("-"));
      const dir = to ? read(to, plain, vars) : undefined;
      if (!dir) cwd = home ?? cwd;
      else if (dir.known) cwd = resolveIn(cwd, dir.text);
    } else if (name !== "sed") assign(seg, plain, vars);
    else {
      // A redirect into a `.claude` file is a real write: its question is the user's to answer.
      if (targets.some(t => sensitive(resolveIn(cwd, read(t, plain, vars).text)))) continue;
      for (const word of askingFiles(words.slice(1), plain, vars)) {
        const file = read(word, plain, vars);
        if (!file.known || file.text === "-") continue;
        const target = resolveIn(cwd, file.text);
        if (sensitive(target))
          return { permissionDecision: "deny", permissionDecisionReason: reason(target) };
      }
    }
  }
  return undefined;
}
