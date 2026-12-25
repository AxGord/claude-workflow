// ENG-DISPATCHER-PLAIN-TEXT-REPLY: main asks the dispatcher a question by SendMessage, the dispatcher answers in
// plain assistant text and ends its turn. The text stays in its transcript, so the stop must be refused.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyHook } from "./test-helpers.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wf-dispatcher-plain-reply-"));
const plugin = path.join(scratch, "plugin");
const cwd = path.join(scratch, "project");
const env = { ...process.env, STATE_DIR: path.join(scratch, "state") };
const script = path.join(plugin, "hooks", "subagent-stop-gate.mjs");

beforeAll(async () => {
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  for (const name of ["subagent-stop-gate", "agent-cap-gate"])
    copyHook(path.join(plugin, "hooks"), name);
  fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
  await build({
    entryPoints: [
      path.join(import.meta.dirname, "subagent-stop-hook.ts"),
      path.join(import.meta.dirname, "agent-cap-hook.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    outdir: path.join(plugin, "build"),
    logLevel: "silent",
  });
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

// The record shapes are the ones Claude Code writes into a dispatcher's transcript.
function fromMain(message: string, origin: object = { kind: "coordinator" }): object {
  return {
    type: "user",
    isSidechain: true,
    isMeta: true,
    origin,
    message: {
      role: "user",
      content: `The coordinator sent a message while you were working:\n${message}\n\nAddress this before completing your current task.`,
    },
  };
}

const assistant = (block: object, stop_reason = "end_turn") => ({
  type: "assistant",
  isSidechain: true,
  message: { role: "assistant", content: [block], stop_reason },
});

const status = "DISPATCHING session=d1 running=5";
const question =
  "Question: why did the pick not admit the urgent TASK-A? Reply in one line with the pick's skip reason. Do not pause anything.";
const answer = "The pick's skip reason for TASK-A was file-touch overlap with a running line.";

function stop(
  name: string,
  records: object[],
  lastText: string,
  agentType = "workflow:dispatcher",
) {
  const file = path.join(scratch, `${name}.jsonl`);
  fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join("\n"));
  return spawnSync(process.execPath, [script], {
    input: JSON.stringify({
      cwd,
      hook_event_name: "SubagentStop",
      session_id: "sess",
      agent_id: "dispatcher",
      agent_type: agentType,
      stop_hook_active: false,
      agent_transcript_path: file,
      background_tasks: [],
      last_assistant_message: lastText,
    }),
    encoding: "utf8",
    env,
  });
}

describe("dispatcher answering main", () => {
  it("refuses an end of turn that answers main's question in plain text only", () => {
    const text = `${answer}\n\n${status}`;
    const r = stop("plain", [fromMain(question), assistant({ type: "text", text })], text);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("SendMessage");
  });

  it("passes when the answer went to main by SendMessage", () => {
    const send = {
      type: "tool_use",
      id: "send",
      name: "SendMessage",
      input: { to: "main", message: answer },
    };
    const sent = {
      type: "user",
      isSidechain: true,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "send", content: '{"success":true}' }],
      },
    };
    const r = stop(
      "sent",
      [
        fromMain(question),
        assistant(send, "tool_use"),
        sent,
        assistant({ type: "text", text: status }),
      ],
      status,
    );
    expect(r.status).toBe(0);
  });

  it("passes the plain DISPATCHING line after a workflow wake", () => {
    const wake = fromMain("dispatch", { kind: "coordinator", plugin: "workflow" });
    const r = stop("wake", [wake, assistant({ type: "text", text: status })], status);
    expect(r.status).toBe(0);
  });

  const reply = `${answer}\n\n${status}`;
  const replied = assistant({ type: "text", text: reply });
  const call = (name: string, input: object) =>
    assistant({ type: "tool_use", id: "call", name, input }, "tool_use");
  const result = (content: string, is_error = false) => ({
    type: "user",
    isSidechain: true,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call", content, is_error }],
    },
  });

  it.each([
    [
      "a tell-me ask",
      "Start the urgent line and tell me in one line which sessions hold the window.",
    ],
    ["a question mark", "Why is TASK-A still pending?"],
    ["a report-back ask", "Ping both drivers. Report back when they move."],
  ])("refuses a plain answer to %s", (_name, message) => {
    const r = stop(`ask-${_name}`, [fromMain(message), replied], reply);
    expect(r.status).toBe(2);
  });

  it.each([
    ["a control message", "lines added: TASK-B (bug, high). Refill at the next slot_free."],
    ["a relay of someone's question", "Pass to the worker, the owner's words: «why is it slow?»"],
  ])("passes prose after %s", (_name, message) => {
    expect(stop(`no-ask-${_name}`, [fromMain(message), replied], reply).status).toBe(0);
  });

  it("refuses when the SendMessage to main failed", () => {
    const send = call("SendMessage", { to: "main", message: answer });
    for (const [name, outcome] of [
      ["error", result("no such agent", true)],
      ["unsuccessful", result('{"success":false}')],
    ] as const) {
      const r = stop(name, [fromMain(question), send, outcome, replied], reply);
      expect(r.status, name).toBe(2);
    }
  });

  it("refuses when the only send went to a driver", () => {
    const send = call("SendMessage", { to: "a1b2c3", message: "continue" });
    const records = [fromMain(question), send, result('{"success":true}'), replied];
    expect(stop("driver-send", records, reply).status).toBe(2);
  });

  it("refuses an answer to a question that arrived before a driver's report in the same turn", () => {
    const peer = fromMain("LANDED abc task=TASK-B", { kind: "peer" });
    const read = call("mcp__plugin_workflow_wf__status", {});
    const records = [fromMain(question), read, result("collect"), peer, replied];
    expect(stop("peer", records, reply).status).toBe(2);
  });

  // A message that arrives while the agent works is an attachment row after a tool result.
  const midTurn = (prompt: string, origin: object = { kind: "coordinator" }) => [
    call("mcp__plugin_workflow_wf__status", {}),
    result("collect"),
    {
      type: "attachment",
      isSidechain: true,
      attachment: { type: "queued_command", prompt, origin, isMeta: true },
    },
  ];

  it("refuses a plain answer to a question that arrived mid-turn", () => {
    const wake = fromMain("dispatch", { kind: "coordinator", plugin: "workflow" });
    const records = [wake, ...midTurn(question), replied];
    expect(stop("mid", records, reply).status).toBe(2);
  });

  it("passes a mid-turn question answered by SendMessage", () => {
    const send = call("SendMessage", { to: "main", message: answer });
    const records = [...midTurn(question), send, result('{"success":true}'), replied];
    expect(stop("mid-sent", records, reply).status).toBe(0);
  });

  it("passes prose after a mid-turn workflow wake", () => {
    const records = [...midTurn(question, { kind: "coordinator", plugin: "workflow" }), replied];
    expect(stop("mid-wake", records, reply).status).toBe(0);
  });

  it("leaves a question of an ended turn alone", () => {
    const wake = fromMain("dispatch", { kind: "coordinator", plugin: "workflow" });
    const records = [fromMain(question), replied, wake, replied];
    expect(stop("later", records, reply).status).toBe(0);
  });

  it("knows a project's own dispatcher type by its DISPATCHING line, and no other agent", () => {
    const records = [fromMain(question), replied];
    expect(stop("heir", records, reply, "dispatcher").status).toBe(2);
    const other = [fromMain(question), assistant({ type: "text", text: answer })];
    expect(stop("other", other, answer, "workflow:driver").status).toBe(0);
  });
});

describe("the dispatcher's instructions", () => {
  const root = path.join(import.meta.dirname, "..");
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

  it("answer main's question by SendMessage, never in plain text", () => {
    const section = /## Answering main\n([\s\S]*?)\n## /u.exec(
      read("templates/drivers/dispatch-driver.md"),
    )?.[1];
    expect(section).toContain('SendMessage({to: "main"');
    expect(section).toMatch(/never in\s+plain text/u);
    expect(read("agents/dispatcher.md")).toMatch(
      /answer it with `SendMessage` to main, never in\s+plain text/u,
    );
  });
});
