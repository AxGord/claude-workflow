// A small shell reader for the hxq gate: a command line becomes statements (split at `;` `&&` `||` `&`
// and newlines), each a pipeline of stages (split at `|`), each a list of words with the quotes taken
// off. Quoted text is data, never a command word; `$( )`, backticks and process substitutions are
// lifted out as bodies of their own (`Stage.subs`) so the caller reads them as commands too. Heredoc
// bodies are cut, redirect targets leave the words (a `<` target stays as an input), comments are
// dropped. Variables are NOT expanded here: a word keeps its `$NAME`. A reader for a guard against
// accidental reads, not an adversary: an unbalanced quote ends the line, nothing is executed.

export interface Stage {
  /** Command words and arguments, quotes removed, `$NAME` kept as written. */
  readonly words: string[];
  /** Targets of `<` redirects: files the stage reads. */
  readonly inputs: string[];
  /** Bodies of `$( )`, backticks and `<( )` found in the stage, each a command line of its own. */
  readonly subs: string[];
}

export type Statement = Stage[];

/** The index just past the `)` that closes a paren opened before `from`; the source length when none does. */
function closingParen(src: string, from: number): number {
  let depth = 1;
  let i = from;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") i += 2;
    else if (c === "'") {
      const e = src.indexOf("'", i + 1);
      i = e < 0 ? src.length : e + 1;
    } else if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') i += src[i] === "\\" ? 2 : 1;
      i++;
    } else {
      if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return i + 1;
      i++;
    }
  }
  return src.length;
}

type Redirect = "out" | "in" | "heredoc" | "herestring";

export function parseShell(src: string): Statement[] {
  const statements: Statement[] = [];
  let pipeline: Stage[] = [];
  let stage: Stage = { words: [], inputs: [], subs: [] };
  let cur = "";
  let open = false;
  let redirect: Redirect | undefined;
  const heredocs: string[] = [];

  const flushWord = (): void => {
    if (!open) return;
    const word = cur;
    cur = "";
    open = false;
    const r = redirect;
    redirect = undefined;
    if (r === "in") stage.inputs.push(word);
    else if (r === "heredoc") heredocs.push(word);
    else if (r === undefined) stage.words.push(word);
  };
  const endStage = (): void => {
    flushWord();
    if (stage.words.length || stage.inputs.length || stage.subs.length) pipeline.push(stage);
    stage = { words: [], inputs: [], subs: [] };
  };
  const endStatement = (): void => {
    endStage();
    if (pipeline.length) statements.push(pipeline);
    pipeline = [];
  };
  const skipHeredocBodies = (from: number): number => {
    let i = from;
    for (const tag of heredocs.splice(0)) {
      while (i < src.length) {
        let e = src.indexOf("\n", i);
        if (e < 0) e = src.length;
        const line = src.slice(i, e).replace(/\r$/, "").replace(/^\t+/, "");
        i = e + 1;
        if (line === tag) break;
      }
    }
    return i;
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === " " || c === "\t" || c === "\r") {
      flushWord();
      i++;
    } else if (c === "\n") {
      endStatement();
      i = heredocs.length ? skipHeredocBodies(i + 1) : i + 1;
    } else if (c === "\\") {
      if (next === "\n") i += 2;
      else {
        cur += next ?? "";
        open = true;
        i += 2;
      }
    } else if (c === "'") {
      const e = src.indexOf("'", i + 1);
      cur += src.slice(i + 1, e < 0 ? src.length : e);
      open = true;
      i = e < 0 ? src.length : e + 1;
    } else if (c === '"') {
      open = true;
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) {
          const n = src[i + 1];
          if (n === "\n") {
            /* a line continuation */
          } else if (n === '"' || n === "\\" || n === "$" || n === "`") cur += n;
          else cur += "\\" + n;
          i += 2;
        } else if (src[i] === "$" && src[i + 1] === "(" && src[i + 2] !== "(") {
          const end = closingParen(src, i + 2);
          stage.subs.push(src.slice(i + 2, end - 1));
          i = end;
        } else if (src[i] === "`") {
          const e = src.indexOf("`", i + 1);
          stage.subs.push(src.slice(i + 1, e < 0 ? src.length : e));
          i = e < 0 ? src.length : e + 1;
        } else cur += src[i++];
      }
      i++;
    } else if (c === "$" && next === "(") {
      open = true;
      if (src[i + 2] === "(") {
        i = closingParen(src, i + 2);
      } else {
        const end = closingParen(src, i + 2);
        stage.subs.push(src.slice(i + 2, end - 1));
        i = end;
      }
    } else if (c === "`") {
      open = true;
      const e = src.indexOf("`", i + 1);
      stage.subs.push(src.slice(i + 1, e < 0 ? src.length : e));
      i = e < 0 ? src.length : e + 1;
    } else if (c === "#" && !open) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === ";" || c === "(" || c === ")") {
      endStatement();
      i++;
    } else if (c === "&" && next === "&") {
      endStatement();
      i += 2;
    } else if (c === "&" && next === ">") {
      flushWord();
      redirect = "out";
      i += src[i + 2] === ">" ? 3 : 2;
    } else if (c === "&") {
      endStatement();
      i++;
    } else if (c === "|" && next === "|") {
      endStatement();
      i += 2;
    } else if (c === "|") {
      endStage();
      i += next === "&" ? 2 : 1;
    } else if (c === ">" || c === "<") {
      // `2>file`: the digits are a file descriptor, not an argument
      if (open && /^\d+$/.test(cur)) {
        cur = "";
        open = false;
      } else flushWord();
      if (c === "<" && next === "(") {
        const end = closingParen(src, i + 2);
        stage.subs.push(src.slice(i + 2, end - 1));
        i = end;
      } else if (c === ">" && next === "(") {
        const end = closingParen(src, i + 2);
        stage.subs.push(src.slice(i + 2, end - 1));
        i = end;
      } else if (c === "<" && src.startsWith("<<<", i)) {
        redirect = "herestring";
        i += 3;
      } else if (c === "<" && next === "<") {
        redirect = "heredoc";
        i += src[i + 2] === "-" ? 3 : 2;
      } else if (c === "<") {
        redirect = next === "&" ? "herestring" : "in";
        i += next === "&" ? 2 : 1;
      } else {
        redirect = "out";
        i += next === ">" || next === "|" ? 2 : 1;
        if (src[i] === "&") i++;
      }
    } else {
      cur += c;
      open = true;
      i++;
    }
  }
  endStatement();
  return statements;
}
