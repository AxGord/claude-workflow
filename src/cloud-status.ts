// The step of a line that runs in a cloud session (docs/queue.md § Cloud window), as both ends know it: the mark the launching
// engine puts on the brief, the small status the engine of the cloud session keeps on a branch of `origin`
// (`cloud-publish.ts`), and what the watch here (`cloud-run.ts`) keeps of it for the plan pane and the dashboard.
//
// A status is data from another machine. It is read whole or not at all: a bounded size, the keys below and no other, every
// text a short name. It is kept in the state directory, not in the queue file, so no prompt, tool answer or command holds it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/** The one file of a status branch. */
export const STATUS_FILE = "wf-cloud-status.json";
export const STATUS_MAX_BYTES = 4_000;

const NameSchema = z.string().regex(/^[\w.-]{1,64}$/);
const TaskSchema = z.string().regex(/^[A-Za-z0-9._-]{1,200}$/);
const TimeSchema = z.string().max(40).datetime();
const BranchSchema = z
  .string()
  .max(300)
  .regex(/^[A-Za-z0-9][\w./-]*$/);

/** The text of a gate's row: words, with nothing a path or a sentence of the task needs. */
export const GateSchema = z.string().regex(/^[A-Za-z0-9][\w .,:*+-]{0,59}$/);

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

function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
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

/** What a cloud session is told of its run: the line, the run's start, the branch its engine keeps the status on. */
const MarkSchema = z
  .object({ task: TaskSchema, run: TimeSchema, branch: BranchSchema })
  .refine(m => m.branch.includes(m.task));
export type CloudMark = z.infer<typeof MarkSchema>;

const MARK = /^\[workflow engine: cloud run\] task=(\S+) run=(\S+) status=(\S+) \(/gm;

/** `brief` with the mark of its run as the last line. */
export const withCloudMark = (brief: string, m: CloudMark): string =>
  `${brief.trimEnd()}\n\n[workflow engine: cloud run] task=${m.task} run=${m.run} status=${m.branch} (read by the workflow engine of this session, which reports its step on that branch; nothing for you to do)\n`;

/** The mark `prompt` ends in; one quoted before it is not the run's. */
export function cloudMarkIn(prompt: string): CloudMark | undefined {
  const m = [...prompt.matchAll(MARK)].at(-1);
  if (m === undefined) return undefined;
  const r = MarkSchema.safeParse({ task: m[1], run: m[2], branch: m[3] });
  return r.success ? r.data : undefined;
}

/** Not named `*.json`: every `*.json` of the state directory is read as a session. */
const RUN_FILE = "cloud-run";
const HereSchema = z.object({
  task: TaskSchema,
  run: TimeSchema,
  branch: BranchSchema,
  cwd: z.string().min(1),
});

function writeWhole(file: string, text: string): void {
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
  /** Set once nothing changed for longer than the state normally takes: for how long, when origin was last asked. */
  readonly silentMs?: number;
}

function stepView(status: CloudStatus, asked: string): CloudStepView {
  const { state, child, since, round, gate, limit_s, changed } = status;
  // counted to the last answer of origin: while nobody asks, nothing is known of a silence
  const silentMs = Date.parse(asked) - Date.parse(changed);
  return {
    step: child === undefined ? state : `${state} › ${child.state}`,
    since,
    ...(round !== undefined ? { round } : {}),
    ...(gate !== undefined ? { gate } : {}),
    ...(limit_s > 0 && silentMs > limit_s * 1000 ? { silentMs } : {}),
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
      ? { ...l, cloudStep: stepView(status, asked) }
      : l;
  });
}
