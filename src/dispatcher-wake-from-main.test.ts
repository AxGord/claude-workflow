import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { WAKE_FROM_MAIN, handbacksOf, type Handback } from "./handback.js";
import { Loader } from "./loader.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { cleanupDir, createFixtureDir } from "./test-helpers.js";

// ENG-DRIVER-WAKES-DISPATCHER-AT-DEPTH: a dispatcher woken too deep to spawn a working driver asks main to wake it,
// and the hand-back the engine records for that tells main the SendMessage to make.

const OWNER = "main-conversation";
const AGENT = "a75a9c35b92dbd7e7";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

async function setup() {
  const dir = createFixtureDir({
    dispatcher: {
      initial: "collect",
      states: {
        collect: { prompt: "collect", transitions: { finish: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
  });
  dirs.push(dir);
  const storage = new Storage(dir, { eventLog: false });
  const engine = new Engine(storage, new Loader(null, dir, null), new Executor());
  const d = (await engine.start("dispatcher", undefined, undefined, dir)).sessionId;
  await storage.update(
    d,
    s =>
      s && {
        ...s,
        agent_id: AGENT,
        claude_session_id: OWNER,
        context: { ...s.context, dispatcher_call: "Agent(...)" },
      },
  );
  const records = (): Handback[] => handbacksOf(storage.read(d)!.context);
  const wire = (action: string, id: string, token?: string): Promise<string> =>
    cliReport([`${action}-handback`, dir, OWNER, d, id, ...(token ? [token] : [])]);
  const deliver = async (id: string): Promise<string> => {
    const token = (await wire("claim", id)).trim();
    const prepared = await wire("prepare", id, token);
    await wire("confirm", id, token);
    return prepared;
  };
  const ask = (line: string): Promise<unknown> => engine.setContext(d, "handback_notice", line);
  return { records, deliver, ask };
}

const LINE = `task=ENG-DRIVER-WAKES-DISPATCHER-AT-DEPTH session=7323fd49 ${WAKE_FROM_MAIN}`;
const CALL = `SendMessage({to: "${AGENT}", message: "respawn driver 7323fd49"})`;

describe("a dispatcher's wake-me notice", () => {
  it("is delivered to main with the whole SendMessage call", async () => {
    const { records, deliver, ask } = await setup();
    await ask(LINE);
    expect(records().map(r => [r.kind, r.text])).toEqual([["NOTICE", `${LINE}: ${CALL}`]]);
    expect(await deliver(records()[0].id)).toContain(`${WAKE_FROM_MAIN}: ${CALL}`);
  });

  it("is one record until main was told, and a new one after", async () => {
    const { records, deliver, ask } = await setup();
    await ask(LINE);
    await ask(LINE);
    expect(records()).toHaveLength(1);
    await deliver(records()[0].id);
    await ask(LINE);
    expect(records().filter(r => r.acked === undefined)).toHaveLength(1);
  });

  it("is the line the shipped dispatcher instructions write and answer", () => {
    const rules = fs.readFileSync(
      path.join(import.meta.dirname, "..", "templates/drivers/dispatch-driver.md"),
      "utf8",
    );
    expect(rules).toContain(WAKE_FROM_MAIN);
    expect(rules).toContain("**`respawn driver <P>`**");
  });

  it("leaves another notice as it is", async () => {
    const { records, ask } = await setup();
    await ask("RELAY to=a1 DONE y");
    expect(records()[0].text).toBe("RELAY to=a1 DONE y");
  });
});
