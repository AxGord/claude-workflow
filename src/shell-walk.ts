// What the gates that follow a command's working directory share (`git-tree-command.ts`, `cd-chain-gate.ts`):
// where a `cd` goes, and which word of a segment names the program. The command itself is read by the splitter
// of the pool gate and the variable reading of the sed gate; nothing here parses a shell text of its own.
import { resolveIn } from "./path-canon.js";
import { basename, type Word } from "./pool-gate.js";
import { read, type Variables } from "./sed-gate.js";

/** Words in front of a command that only run it; the value is whether it takes a number as its first operand. */
const RUNNERS: Readonly<Record<string, boolean>> = {
  env: false,
  rtk: false,
  command: false,
  exec: false,
  nohup: false,
  time: false,
  sudo: false,
  nice: false,
  stdbuf: false,
  timeout: true,
};

/** The index of the word that names the program, past the runners and their options. */
export function programAt(words: readonly Word[]): { at: number; fed: boolean } {
  let k = 0;
  let fed = false;
  while (k < words.length) {
    const name = basename(words[k].value);
    if (name === "xargs") {
      fed = true;
      k++;
      while (k < words.length && words[k].value.startsWith("-")) {
        if (/^-[IEnPLsd]$/.test(words[k].value)) k++;
        k++;
      }
      continue;
    }
    if (!Object.hasOwn(RUNNERS, name)) break;
    k++;
    while (k < words.length && /^(-|[A-Za-z_]\w*=)/.test(words[k].value)) {
      if (/^(-u|-n)$/.test(words[k].value)) k++;
      k++;
    }
    if (RUNNERS[name] && /^\d/.test(words[k]?.value ?? "")) k++;
    if (name === "rtk" && words[k]?.value === "proxy") k++;
  }
  return { at: k, fed };
}

/** The operand of a `cd` / `pushd` call; undefined for one with none (it goes home). */
export function cdOperand(words: readonly Word[]): Word | undefined {
  return words.slice(1).find(w => w.value === "-" || !w.value.startsWith("-"));
}

/** Where a `cd` / `pushd` of `words` goes from `from`; undefined when only the run can tell. */
export function cdDestination(
  words: readonly Word[],
  command: string,
  vars: Variables,
  from: string | undefined,
): string | undefined {
  const to = cdOperand(words);
  if (!to) return vars.get("HOME");
  const r = read(to, command, vars);
  return r.known && r.text !== "-" && from !== undefined ? resolveIn(from, r.text) : undefined;
}
