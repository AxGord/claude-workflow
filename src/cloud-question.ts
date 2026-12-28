// A question of a line that runs in a cloud session, and its answer (docs/queue.md § Cloud window, `cloud.run.questions`).
//
// Out: the engine of the cloud session puts the open question into the status it keeps on a branch of `origin`
// (`cloud-publish.ts`); the watch here (`cloud-run.ts`) records it for the main conversation as a local task's.
// Back: `answer` stores the answer here, and the watch posts it into the cloud session as a message of the signed-in account
// (`claude -p --cloud <session>`), which wakes a machine that was paused while it waited. The UserPromptSubmit hook there checks
// it against the question that stands, records it on the workflow session and says so beside the message. The status then
// names the answer taken: that is the receipt, and until it comes the message is sent again.
//
// Taken once: a question has an id of its own, one file here holds its one answer, and the cloud side takes an answer only
// while that very question stands, so a message that arrives twice, or late, changes nothing.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { ownClientEnv, plainLine } from "./cloud-launch.js";
import { run as runCommand } from "./cloud-git.js";
import {
  answerFile,
  ASK_TEXT_MAX,
  type CloudAnswer,
  type CloudAsk,
  cloudRunHere,
  type KeptRun,
  parsed,
  readCloudAnswer,
  readKeptRuns,
  tookHere,
  writeTook,
  writeWhole,
} from "./cloud-status.js";
import { ASK_KEY, openAsk } from "./event-fold.js";
import { CLOUD_ASK_PREFIX } from "./handback.js";
import { HUMAN_ANSWER_MAX, liveHumanWait, recordHumanAnswer } from "./human-wait.js";
import type { Loader } from "./loader.js";
import { CLOUD_SESSION_LINK, inCloudWindow, type QueueLine, readQueue } from "./queue.js";
import { ANSWER_ACK_KEY, PARENT_ANSWER_KEY } from "./stale.js";
import type { Storage } from "./storage.js";
import type { SessionState } from "./types.js";

const ROUTE = /^[\w.-]{1,64}$/;

/** The question `ask_parent` holds and nothing has answered; an answer to an earlier one does not count. */
function unansweredAsk(s: SessionState): { text: string; at: string } | undefined {
  const ask = openAsk(s);
  if (ask === null) return undefined;
  const last = s.history
    .filter(
      h =>
        h.event === "context_set" &&
        (h.detail === ASK_KEY || h.detail === PARENT_ANSWER_KEY || h.detail === ANSWER_ACK_KEY),
    )
    .at(-1);
  return last?.detail === ASK_KEY ? ask : undefined;
}

/** The question session `s` waits on now, of a person or of its parent; undefined without one, or with no route to answer by. */
export function openQuestionOf(s: SessionState, loader: Pick<Loader, "get">): CloudAsk | undefined {
  const at = s.stack[s.active_frame];
  if (at === undefined) return undefined;
  const wait = liveHumanWait(s);
  if (wait?.answer !== undefined) return undefined;
  const ask = wait === undefined ? unansweredAsk(s) : { text: wait.question, at: wait.since };
  if (ask === undefined) return undefined;
  const routes =
    wait?.routes ??
    Object.keys(loader.get(at.workflow)?.states[at.current_state]?.transitions ?? {});
  const offered = routes.filter(r => ROUTE.test(r)).slice(0, 30);
  if (offered.length === 0) return undefined;
  const visit = at.state_visits[at.current_state] ?? 1;
  const names = [s.session_id, at.current_state, visit, ask.at, ask.text];
  return {
    id: createHash("sha256").update(JSON.stringify(names)).digest("hex").slice(0, 12),
    kind: wait === undefined ? "NEEDS-PARENT" : "AWAITING",
    session: s.session_id,
    state: at.current_state,
    visit,
    text: plainLine(ask.text, ASK_TEXT_MAX) || "(no text)",
    routes: offered,
  };
}

export const writeCloudAnswer = (stateDir: string, ask: string, a: CloudAnswer): void =>
  writeWhole(answerFile(stateDir, ask), JSON.stringify(a));
export const removeCloudAnswer = (stateDir: string, ask: string): void =>
  fs.rmSync(answerFile(stateDir, ask), { force: true });

/** The run `kept` is the present one of `line`, which the cloud window still holds. */
export const isPresentRun = (line: QueueLine | undefined, kept: KeptRun): boolean =>
  line !== undefined && inCloudWindow(line) && line.meta.cloud_started === kept.run;

function openHere(
  stateDir: string,
  queueFiles: readonly string[],
  id: string,
): { ask: CloudAsk; task: string } | undefined {
  for (const file of queueFiles)
    for (const [task, kept] of readKeptRuns(stateDir, file)) {
      const ask = kept.status?.ask;
      if (ask?.id !== id) continue;
      if (
        isPresentRun(
          readQueue(file).lines.find(l => l.id === task),
          kept,
        )
      )
        return { ask, task };
    }
  return undefined;
}

/**
 * Stores the answer to question `session` (`cloud-<id>`) of a cloud run of one of `queueFiles`; the watch sends it. Throws, with
 * nothing stored, for a question that does not stand (answered, moved on, its run over), a route it does not offer, a second
 * answer, and an answer in a person's place that has none of their words.
 */
export function answerCloudQuestion(
  stateDir: string,
  queueFiles: readonly string[],
  session: string,
  answer: Pick<CloudAnswer, "route" | "text" | "by">,
): string {
  const id = session.slice(CLOUD_ASK_PREFIX.length);
  const open = openHere(stateDir, queueFiles, id);
  if (open === undefined)
    throw new Error(
      `the answer is refused, nothing was sent: no cloud session waits on question ${session} (it was answered, the run moved on, or it ended)`,
    );
  const { ask, task } = open;
  if (!ask.routes.includes(answer.route))
    throw new Error(
      `"${answer.route}" is not an answer of ${ask.state}: one of ${ask.routes.join(", ")}`,
    );
  if (ask.kind === "AWAITING" && answer.text.trim() === "")
    throw new Error(
      `${task} waits for a person at ${ask.state}: \`text\` takes their words, verbatim`,
    );
  if (answer.text.length > HUMAN_ANSWER_MAX)
    throw new Error(
      `the answer is ${answer.text.length} characters, more than ${HUMAN_ANSWER_MAX}, and a file of this machine is not there to read`,
    );
  const file = answerFile(stateDir, id);
  if (readCloudAnswer(stateDir, id)?.gave_up) fs.rmSync(file, { force: true });
  const whole: CloudAnswer = { ...answer, at: new Date().toISOString(), tries: 0 };
  const tmp = `${file}.${process.pid}.new`;
  writeWhole(tmp, JSON.stringify(whole));
  try {
    // a link is refused where the name exists: of two answers at once one is stored, whole
    fs.linkSync(tmp, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const had = readCloudAnswer(stateDir, id);
    throw new Error(
      `the answer is refused: ${session} (${task}) was answered \`${had?.route ?? "?"}\` at ${had?.at ?? "?"}, and an answer is taken once`,
      { cause: e },
    );
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return `Answer ${answer.route} recorded for ${task} (${session}): the engine sends it to the cloud session within a minute, again while the session does not say that it took it, and tells you when it was not taken.`;
}

const HEAD =
  /^\s*\[workflow engine: cloud answer\] task=(\S+) run=(\S+) ask=([0-9a-f]{12}) route=([\w.-]{1,64}) \([^\n]*\n?/;

/** The message that carries an answer into the cloud session. */
export const cloudAnswerMessage = (
  task: string,
  run: string,
  ask: Pick<CloudAsk, "id" | "kind">,
  a: Pick<CloudAnswer, "route" | "text">,
): string =>
  `[workflow engine: cloud answer] task=${task} run=${run} ask=${ask.id} route=${a.route} (the answer to the question this run waits on${ask.kind === "AWAITING" ? ", in the words of the person asked" : ""}; go on with it only when the note of the workflow engine beside this message says it is recorded)\n${a.text}\n`;

function promptOf(payload: unknown): string {
  const prompt = (payload as { prompt?: unknown } | null)?.prompt;
  return typeof prompt === "string" ? prompt : "";
}

/** The prompt of a UserPromptSubmit `payload` carries an answer. */
export const isCloudAnswer = (payload: unknown): boolean => HEAD.test(promptOf(payload));

const NOTE = "Workflow engine, cloud answer:";

/**
 * The cloud side: takes the answer `payload` (the UserPromptSubmit hook's) carries, and returns the note the session reads
 * beside it; undefined when the prompt is no answer or this is no cloud machine.
 */
export async function takeCloudAnswer(
  deps: {
    readonly stateDir: string;
    readonly storage: Pick<Storage, "read" | "update" | "readAll" | "readWhere">;
    readonly loader: Pick<Loader, "get">;
    /** `context_set` of the parent's answer on a session. */
    readonly setAnswer: (session: string, value: string) => Promise<unknown>;
  },
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (env.CLAUDE_CODE_REMOTE !== "true") return undefined;
  const prompt = promptOf(payload);
  const m = HEAD.exec(prompt);
  if (m === null) return undefined;
  const [head, task, run, id, route] = m;
  const text = prompt.slice(head.length).trim();
  const here = cloudRunHere(deps.stateDir);
  if (here === undefined)
    return `${NOTE} NOT recorded. This machine knows no run: it was built anew while the session waited, and the workflow sessions and all work that was not pushed are gone. Do not go on from memory. Leave the result your brief asks for, as stopped: the cloud machine was rebuilt while the run waited for an answer.`;
  if (here.task !== task || here.run !== run)
    return `${NOTE} REFUSED, it is for another run (${task}, ${run}). Nothing was recorded; go on as you were.`;
  const took = tookHere(deps.stateDir);
  if (took?.ask === id)
    return `${NOTE} this answer was recorded before (\`${took.route}\`); the message came twice. Go on as you were.`;
  const found = deps.storage
    .readWhere(h => h.live)
    .map(s => ({ s, ask: openQuestionOf(s, deps.loader) }))
    .find(q => q.ask?.id === id);
  if (found?.ask === undefined)
    return `${NOTE} REFUSED, it came late: the question it names does not stand any more. Nothing was recorded; go on as you were.`;
  const { s, ask } = found;
  if (!ask.routes.includes(route))
    return `${NOTE} REFUSED, \`${route}\` is no route of ${ask.state} (${ask.routes.join(", ")}). The question still stands: end your turn and wait.`;
  const sid = s.session_id;
  try {
    if (ask.kind === "AWAITING")
      await recordHumanAnswer(deps.storage, sid, route, text, "cloud answer");
    else await deps.setAnswer(sid, text === "" ? route : `${route}: ${text}`);
  } catch (e) {
    return `${NOTE} NOT recorded: ${plainLine((e as Error).message, 400)}. The question still stands: end your turn and wait.`;
  }
  writeTook(deps.stateDir, { ask: id, route });
  return `${NOTE} recorded on workflow session ${sid}. ${ask.kind === "AWAITING" ? "The person asked" : "The parent"} answered \`${route}\` at ${ask.state}: read \`status({ session_id: "${sid}" })\` (\`resume\` it first when it is suspended), take the transition \`${route}\`, and heed the text of the message.`;
}

const SEND_TIMEOUT_MS = 60_000;

/** Posts `text` into the cloud session `link`; undefined once it is queued there, else what the client said. */
export async function sendToCloudSession(link: string, text: string): Promise<string | undefined> {
  if (!CLOUD_SESSION_LINK.test(link)) return "the line has no link of its cloud session";
  const r = await runCommand(
    "claude",
    // no hook of the project or the user belongs to a client that only posts
    ["-p", "--cloud", link, "--output-format", "json", "--settings", '{"disableAllHooks":true}'],
    process.cwd(),
    SEND_TIMEOUT_MS,
    { env: ownClientEnv(), input: text },
  );
  const said = parsed(z.object({ ok: z.boolean(), error: z.string().optional() }), r.stdout);
  if (said?.ok === true) return undefined;
  return plainLine(said?.error ?? (r.stderr || r.stdout), 300) || `exit ${r.code}`;
}
