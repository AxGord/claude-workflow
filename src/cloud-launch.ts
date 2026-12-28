// Starts one Claude cloud session and says what the client answered. `claude --cloud <text>` starts a new session only in an
// interactive terminal (with `-p`, or with no terminal, it takes an existing session's id and nothing else), so the client
// runs under `script`, the pseudo-terminal every macOS and Linux has. It prints `View: https://claude.ai/code/session_…` and
// ends by itself; the session goes on in the cloud. A question on its screen (folder trust, an upload) is a person's to
// answer: nothing is ever typed into that terminal, the client is ended and the question's text is the answer.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { shellCommand } from "./posix-shell.js";
import { killProcessGroup } from "./process.js";

export interface CloudLaunch {
  /** The checkout the session is started from: the cloud clones its GitHub remote. */
  readonly cwd: string;
  readonly brief: string;
  /** The session's display name. */
  readonly name: string;
  readonly model?: string;
  readonly permissionMode?: string;
}

/**
 * `started` = the session's link; `asks` = the client stood at a question; `refused` = it ended with no session;
 * `silent` = no answer in time, so a session may or may not exist.
 */
export type CloudLaunchOutcome =
  | { readonly kind: "started"; readonly link: string }
  | { readonly kind: "asks" | "refused" | "silent"; readonly text: string };

const LAUNCH_TIMEOUT_MS = 150_000;
/** A question is read this long after its first sign, so its whole text is on the screen. */
const QUESTION_SETTLE_MS = 1_000;
/** How long the client may take to end by itself once it named the session. */
const CLIENT_END_MS = 15_000;
const SCREEN_MAX = 200_000;
/** The longest text one argument (or one environment variable) of a Linux process holds, with room to spare. */
const BRIEF_MAX_BYTES = 120_000;

/** What ties the new client to the conversation this server belongs to, and the switch that forces an upload. */
const NOT_INHERITED = [
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SSE_PORT",
  "CCR_FORCE_BUNDLE",
];

/** `env` for a client of its own: undefined for each variable that ties it to this server's conversation. */
export const ownClientEnv = (): Record<string, undefined> =>
  Object.fromEntries(NOT_INHERITED.map(name => [name, undefined]));

/** A whole id: one the screen ends in may be cut short. */
const SESSION_ID = /\b(?:session|cse)_[A-Za-z0-9]{8,}(?=[^A-Za-z0-9])/g;

/** One line of plain text, cut to `max`: what another program wrote, fit for a note, a pane row or a message. */
export function plainLine(text: string, max: number): string {
  const line = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The screen's text: a cursor jump is a space, the other control sequences are nothing. */
function screenText(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return stripVTControlCharacters(raw.replace(/\x1b\[\d*(?:;\d*)*[CGHf]/g, " ")).replace(
    /[─━│┃╭╮╰╯┌┐└┘]+/g,
    " ",
  );
}

/** The link the client printed for the session it created; an id the brief itself names is not one. */
export function sessionLinkIn(screen: string, brief: string): string | undefined {
  const id = (screenText(screen).match(SESSION_ID) ?? []).find(s => !brief.includes(s));
  return id === undefined ? undefined : `https://claude.ai/code/${id}`;
}

/** The client waits for a person: a menu, a yes/no, a folder-trust or an upload question. */
export function asksPerson(screen: string): boolean {
  const packed = screenText(screen).replace(/\s+/g, "").toLowerCase();
  return /entertoconfirm|[([]y\/n[)\]]|doyoutrust|❯1\.|pressenterto/.test(packed);
}

const lastWords = (screen: string): string => {
  const text = plainLine(screenText(screen), SCREEN_MAX);
  return text.length > 600 ? `…${text.slice(-600)}` : text;
};

const quoted = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** Why `brief` cannot be the text of a new session; null when it can. */
export function briefRefusal(brief: string): string | null {
  const text = brief.trim();
  if (text === "") return "it is empty";
  if (Buffer.byteLength(brief) > BRIEF_MAX_BYTES)
    return `it is over ${BRIEF_MAX_BYTES} bytes, more than a command line holds`;
  // the client would take these for an option or for an existing session
  if (text.startsWith("-")) return "it starts with `-`";
  if (/^(?:(?:session|cse)_|https?:\/\/)\S*$/.test(text)) return "it is a session id or a link";
  return null;
}

/** The shell line inside the terminal: the brief travels in the environment, so no quoting of it can go wrong. */
function clientCommand(l: CloudLaunch): string {
  const options = [
    ...(l.permissionMode !== undefined ? ["--permission-mode", l.permissionMode] : []),
    ...(l.model !== undefined ? ["--model", l.model] : []),
    "--name",
    l.name,
  ];
  return [
    "stty cols 400 rows 60 2>/dev/null",
    "brief=$WF_CLOUD_BRIEF",
    "unset WF_CLOUD_BRIEF WF_CLOUD_CLIENT",
    `exec claude ${options.map(quoted).join(" ")} --cloud "$brief"`,
  ].join("; ");
}

export async function launchCloudSession(
  launch: CloudLaunch,
  opts: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): Promise<CloudLaunchOutcome> {
  if (process.platform === "win32")
    return {
      kind: "refused",
      text: "a cloud session is started from macOS or Linux only (it needs the `script` command)",
    };
  const timeoutMs = opts.timeoutMs ?? LAUNCH_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  for (const name of NOT_INHERITED) delete env[name];
  env.TERM ??= "xterm-256color";
  env.WF_CLOUD_BRIEF = launch.brief;
  env.WF_CLOUD_CLIENT = clientCommand(launch);
  const ended = `wf-cloud-ended-${randomBytes(6).toString("hex")}`;
  const terminal =
    process.platform === "darwin"
      ? 'script -q /dev/null sh -c "$WF_CLOUD_CLIENT"'
      : `script -qfec 'sh -c "$WF_CLOUD_CLIENT"' /dev/null`;
  // `script` takes no socket (what node gives a child as a pipe) for its input, and an input at its end types ^D: a silent pipe is neither
  const wait = Math.ceil((timeoutMs + CLIENT_END_MS) / 1000);
  const line = `sleep ${wait} | { ${terminal}; echo; echo ${ended}; }`;
  return new Promise(resolve => {
    const child = spawn(shellCommand(env, undefined, launch.cwd), ["-c", line], {
      cwd: launch.cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let screen = "";
    let over = false;
    let named = false;
    let settle: NodeJS.Timeout | undefined;
    const finish = (outcome: CloudLaunchOutcome): void => {
      if (over) return;
      over = true;
      clearTimeout(settle);
      clearTimeout(deadline);
      if (child.pid !== undefined) killProcessGroup(child.pid);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(outcome);
    };
    const deadline = setTimeout(
      () => finish({ kind: "silent", text: lastWords(screen) }),
      timeoutMs,
    );
    const look = (chunk: string): void => {
      screen = (screen + chunk).slice(-SCREEN_MAX);
      const clientEnded = screen.includes(ended);
      const link = sessionLinkIn(screen, launch.brief);
      if (link !== undefined) {
        if (clientEnded) return finish({ kind: "started", link });
        if (named) return;
        named = true;
        clearTimeout(settle);
        clearTimeout(deadline);
        settle = setTimeout(() => finish({ kind: "started", link }), CLIENT_END_MS);
      } else if (clientEnded) {
        finish({
          kind: asksPerson(screen) ? "asks" : "refused",
          text: lastWords(screen.replace(ended, "")),
        });
      } else if (settle === undefined && asksPerson(screen)) {
        settle = setTimeout(
          () => finish({ kind: "asks", text: lastWords(screen) }),
          QUESTION_SETTLE_MS,
        );
      }
    };
    child.stdout.setEncoding("utf8").on("data", look);
    child.stderr.setEncoding("utf8").on("data", look);
    child.on("error", err => finish({ kind: "refused", text: err.message }));
    child.on("close", () => finish({ kind: "refused", text: lastWords(screen) }));
  });
}
