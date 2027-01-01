// The step of a line that runs in a cloud session (docs/queue.md § Cloud window), as both ends know it: the mark the launching
// engine puts on the brief, the small status the engine of the cloud session keeps on a branch of `origin`
// (`cloud-publish.ts`), and what the watch here (`cloud-run.ts`) keeps of it for the plan pane and the dashboard.
//
// A status is data from another machine. It is read whole or not at all: a bounded size, the keys below and no other, every
// text a short name but a question's (`cloud.run.questions`), which is one line with no control character. It is kept in the state directory, not in the queue file, so no prompt, tool answer or command holds it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { plainLine } from "./cloud-launch.js";

/** The one file of a status branch. */
export const STATUS_FILE = "wf-cloud-status.json";
/** Holds the longest question in any script. */
export const STATUS_MAX_BYTES = 12_000;

const NameSchema = z.string().regex(/^[\w.-]{1,64}$/);
const TaskSchema = z.string().regex(/^[A-Za-z0-9._-]{1,200}$/);
const TimeSchema = z.string().max(40).datetime();
const BranchSchema = z
  .string()
  .max(300)
  .regex(/^[A-Za-z0-9][\w./-]*$/);

/** The text of a gate's row: words, with nothing a path or a sentence of the task needs. */
export const GateSchema = z.string().regex(/^[A-Za-z0-9][\w .,:*+-]{0,59}$/);

/** The longest question told; the whole of a longer one is in the cloud session. */
export const ASK_TEXT_MAX = 2_000;
export const AskIdSchema = z.string().regex(/^[0-9a-f]{12}$/);

/** The question the task waits on (`cloud-question.ts`). Its text is a sentence of the task: one line, no control character. */
const AskSchema = z.strictObject({
  /** Names this one question: another state, visit, time or text has another id. */
  id: AskIdSchema,
  /** `AWAITING` = only a person may answer it. */
  kind: z.enum(["NEEDS-PARENT", "AWAITING"]),
  session: NameSchema,
  state: NameSchema,
  visit: z.number().int().min(1).max(10_000),
  text: z
    .string()
    .min(1)
    .refine(t => t === plainLine(t, ASK_TEXT_MAX)),
  routes: z.array(NameSchema).min(1).max(30),
});
export type CloudAsk = z.infer<typeof AskSchema>;

const TookSchema = z.strictObject({ ask: AskIdSchema, route: NameSchema });
/** The last answer the cloud session took: the question's id and the route. */
export type CloudTook = z.infer<typeof TookSchema>;

/** Where the line's task stands, without the time it was told. */
const StepSchema = z.strictObject({
  workflow: NameSchema,
  state: NameSchema,
  /** The deepest session under the task's own, when it has one: that is where the work stands. */
  child: z.strictObject({ workflow: NameSchema, state: NameSchema }).optional(),
  /** When the state was entered (the child's, with one). */
  since: TimeSchema,
  /** How long the state may stand with no change before it counts as silent, in seconds; 0 = for ever. */
  limit_s: z.number().int().min(0).max(31_536_000),
  /** The visit of the task's own state, from the second on. */
  round: z.number().int().min(2).max(10_000).optional(),
  /** The row a gate runs now. */
  gate: GateSchema.optional(),
  /** Both only from a run whose mark says its questions are carried (`cloud.run.questions`). */
  ask: AskSchema.optional(),
  took: TookSchema.optional(),
});
export type CloudStep = z.infer<typeof StepSchema>;

const StatusSchema = StepSchema.extend({
  v: z.literal(1),
  task: TaskSchema,
  /** The run's start on the launching machine: a status of an earlier run of the line is not this one's. */
  run: TimeSchema,
  /** When this status took the place of the one before. */
  changed: TimeSchema,
});
export type CloudStatus = z.infer<typeof StatusSchema>;

export function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  try {
    const r = schema.safeParse(JSON.parse(text));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/** `step` as a cloud session may tell it; undefined when a part of it is not a plain name. */
export const tellableStep = (step: CloudStep): CloudStep | undefined => {
  const r = StepSchema.safeParse(step);
  return r.success ? r.data : undefined;
};

/** The status `text` spells for this run of `task`; undefined for anything else. */
export function parseCloudStatus(text: string, task: string, run: string): CloudStatus | undefined {
  const status = parsed(StatusSchema, text);
  return status?.task === task && status.run === run ? status : undefined;
}

/**
 * What a cloud session is told of its run: the line, the run's start, the branch its engine keeps the status on, and whether
 * the engine that started it carries questions (one that does not would read a status with a question as none).
 */
const MarkSchema = z
  .object({
    task: TaskSchema,
    run: TimeSchema,
    branch: BranchSchema,
    questions: z.literal(true).optional(),
  })
  .refine(m => m.branch.includes(m.task));
export type CloudMark = z.infer<typeof MarkSchema>;

const MARK = /^\[workflow engine: cloud run\] task=(\S+) run=(\S+) status=(\S+) \((questions; )?/gm;

const NOTHING_TO_DO =
  "read by the workflow engine of this session, which reports its step on that branch; nothing for you to do";
/** What the session itself has to know: how to leave a question, and that only the engine's note makes an answer one. */
const HOW_TO_ASK =
  "questions; read by the workflow engine of this session, which reports its step on that branch and carries questions to the conversation that started this run. A state that waits for a person: leave the wait standing. A decision only the parent can take: `context_set` the key `ask_parent` on the workflow session, with the question whole. Then end your turn, with no polling and no timer: the answer comes as a message, hours later if need be, and the workflow engine says beside it whether it is recorded";

/** `brief` with the mark of its run as the last line. */
export const withCloudMark = (brief: string, m: CloudMark): string =>
  `${brief.trimEnd()}\n\n[workflow engine: cloud run] task=${m.task} run=${m.run} status=${m.branch} (${m.questions ? HOW_TO_ASK : NOTHING_TO_DO})\n`;

/** The mark `prompt` ends in; one quoted before it is not the run's. */
export function cloudMarkIn(prompt: string): CloudMark | undefined {
  const m = [...prompt.matchAll(MARK)].at(-1);
  if (m === undefined) return undefined;
  const r = MarkSchema.safeParse({
    task: m[1],
    run: m[2],
    branch: m[3],
    ...(m[4] ? { questions: true } : {}),
  });
  return r.success ? r.data : undefined;
}

/** Not named `*.json`: every `*.json` of the state directory is read as a session. */
const RUN_FILE = "cloud-run";
const HereSchema = z.object({
  task: TaskSchema,
  run: TimeSchema,
  branch: BranchSchema,
  questions: z.literal(true).optional(),
  cwd: z.string().min(1),
});

export function writeWhole(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function readWhole(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * Records the run a prompt names (`payload` is the UserPromptSubmit hook's). Only on a cloud machine, which Claude Code marks with
 * `CLAUDE_CODE_REMOTE=true`: this record is the one thing that lets an engine push, so no other machine ever has it.
 */
export function recordCloudRun(
  stateDir: string,
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.CLAUDE_CODE_REMOTE !== "true") return;
  const { prompt, cwd } = (payload ?? {}) as { prompt?: unknown; cwd?: unknown };
  if (typeof prompt !== "string" || typeof cwd !== "string" || !path.isAbsolute(cwd)) return;
  const mark = cloudMarkIn(prompt);
  if (mark !== undefined)
    writeWhole(path.join(stateDir, RUN_FILE), JSON.stringify({ ...mark, cwd }));
}

/** The run this machine was started for, with the checkout it runs in; undefined on every machine a cloud window did not start. */
export const cloudRunHere = (stateDir: string): z.infer<typeof HereSchema> | undefined =>
  parsed(HereSchema, readWhole(path.join(stateDir, RUN_FILE)));

/** Not under `*.json`, as above: the last answer this cloud machine's run took. */
const TOOK_FILE = "cloud-took";
export const writeTook = (stateDir: string, took: CloudTook): void =>
  writeWhole(path.join(stateDir, TOOK_FILE), JSON.stringify(took));
export const tookHere = (stateDir: string): CloudTook | undefined =>
  parsed(TookSchema, readWhole(path.join(stateDir, TOOK_FILE)));

/** The step told last, kept while it holds a question: once its session has ended, nothing else says that the question is closed. */
const ASKED_FILE = "cloud-asked";
export function keepAsked(stateDir: string, step: CloudStep): void {
  const file = path.join(stateDir, ASKED_FILE);
  if (step.ask !== undefined) writeWhole(file, JSON.stringify(step));
  else fs.rmSync(file, { force: true });
}
export const askedHere = (stateDir: string): CloudStep | undefined =>
  parsed(StepSchema, readWhole(path.join(stateDir, ASKED_FILE)));

/** An answer as this machine keeps it until the cloud session took it. */
const AnswerSchema = z.object({
  route: z.string(),
  text: z.string(),
  at: z.string(),
  by: z.string(),
  /** How often it was sent, and when it is due again. */
  tries: z.number().int().min(0),
  due: z.string().optional(),
  /** What the client said to the last attempt it refused. */
  refused: z.string().optional(),
  /** No receipt after every attempt: main was told, and may answer again. */
  gave_up: z.literal(true).optional(),
});
export type CloudAnswer = z.infer<typeof AnswerSchema>;

export const answerFile = (stateDir: string, ask: string): string =>
  path.join(stateDir, "cloud-answers", AskIdSchema.parse(ask));

export const readCloudAnswer = (stateDir: string, ask: string): CloudAnswer | undefined =>
  parsed(AnswerSchema, readWhole(answerFile(stateDir, ask)));

/** What the watch keeps of one line's run: from the start of its session until the line ended and its branch is gone. */
const KeptSchema = z.object({
  run: z.string(),
  branch: z.string(),
  repo: z.string(),
  /** The commit of the branch that was read last. */
  sha: z.string().optional(),
  /** When origin was last asked. */
  asked: z.string().optional(),
  status: StatusSchema.optional(),
  /** The question the run waits on, and since when that is known here. */
  asking: z.object({ id: AskIdSchema, since: TimeSchema }).optional(),
  /** How long the run waited for the answers it already has: no part of its time limit. */
  waited_ms: z.number().min(0).optional(),
  /** How often origin refused to remove the branch. */
  refused: z.number().optional(),
});
export type KeptRun = z.infer<typeof KeptSchema>;

function keptFile(stateDir: string, queueFile: string): string {
  const key = createHash("sha256").update(queueFile).digest("hex").slice(0, 32);
  return path.join(stateDir, "cloud-status", key);
}

/** The runs kept for the lines of `queueFile`, by line id. */
export const readKeptRuns = (stateDir: string, queueFile: string): Map<string, KeptRun> =>
  new Map(
    parsed(z.array(z.tuple([z.string(), KeptSchema])), readWhole(keptFile(stateDir, queueFile))),
  );

export function writeKeptRuns(
  stateDir: string,
  queueFile: string,
  runs: ReadonlyMap<string, KeptRun>,
): void {
  const file = keptFile(stateDir, queueFile);
  if (runs.size > 0) writeWhole(file, JSON.stringify([...runs]));
  else fs.rmSync(file, { force: true });
}

/** The step of a cloud line as the plan pane and the dashboard draw it. */
export interface CloudStepView {
  /** `state`, or `state › state` with the deepest session's. */
  readonly step: string;
  readonly since: string;
  readonly round?: number;
  readonly gate?: string;
  /** Set while the run waits for an answer: a person's (`asks you`), one the main conversation may give, or one on its way there. */
  readonly asks?: "asks you" | "asks main" | "answer sent";
  /** Set once nothing changed for longer than the state normally takes: when the last change was told. */
  readonly silentSince?: string;
}

/** `state`, or `state › state` with the deepest session's. */
export const stepName = ({ state, child }: CloudStep): string =>
  child === undefined ? state : `${state} › ${child.state}`;

/** The step told stands for longer than its state's own limit at `at`. */
export const stoodPastLimit = (status: CloudStatus, at: number): boolean =>
  status.limit_s > 0 && at - Date.parse(status.changed) > status.limit_s * 1000;

function asksView(stateDir: string, ask: CloudAsk): CloudStepView["asks"] {
  const answer = readCloudAnswer(stateDir, ask.id);
  if (answer !== undefined && !answer.gave_up) return "answer sent";
  return ask.kind === "AWAITING" ? "asks you" : "asks main";
}

function stepView(stateDir: string, status: CloudStatus, asked: string): CloudStepView {
  const { since, round, gate, ask, changed } = status;
  return {
    step: stepName(status),
    since,
    ...(round !== undefined ? { round } : {}),
    ...(gate !== undefined ? { gate } : {}),
    ...(ask !== undefined ? { asks: asksView(stateDir, ask) } : {}),
    // counted to the last answer of origin: while nobody asks, nothing is known of a silence
    ...(stoodPastLimit(status, Date.parse(asked)) ? { silentSince: changed } : {}),
  };
}

/** `lines` with the step of each one the cloud window holds, where its present run told one. */
export function withCloudSteps<
  T extends { readonly id: string; readonly window?: string; readonly cloudStarted?: string },
>(
  stateDir: string,
  queueFile: string,
  lines: readonly T[],
): (T & { readonly cloudStep?: CloudStepView })[] {
  if (!lines.some(l => l.window !== undefined)) return [...lines];
  const kept = readKeptRuns(stateDir, queueFile);
  return lines.map(l => {
    const { run, status, asked } = kept.get(l.id) ?? {};
    return l.window !== undefined && status && asked !== undefined && run === l.cloudStarted
      ? { ...l, cloudStep: stepView(stateDir, status, asked) }
      : l;
  });
}
