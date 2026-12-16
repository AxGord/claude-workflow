import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";

vi.mock("./process.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./process.js")>()),
  processStart: () => "fixture process",
  ownerAlive: () => true,
}));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function fixture(saved?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-idle-dispatcher-"));
  dirs.push(dir);
  const storage = new Storage(dir, { eventLog: false });
  await storage.write("dispatcher", {
    session_id: "dispatcher",
    claude_session_id: "main",
    agent_id: "agent-ended",
    started_at: new Date().toISOString(),
    active_frame: 0,
    stack: [
      {
        workflow: "batch",
        current_state: "collect",
        state_visits: { collect: 1 },
        total_transitions: 0,
      },
    ],
    overrides: {},
    context: { wake_owed: "window-refill:raised", owner_wake_claimed: saved },
    history: [],
  });
  const call = (action: string, token?: string, key = "agent:window-refill:raised") =>
    cliReport([`${action}-owner-wake`, dir, "main", "dispatcher", key, ...(token ? [token] : [])]);
  const claim = () => storage.read("dispatcher")?.context.owner_wake_claimed;
  return { storage, call, claim };
}

it("expires an unmoved dispatcher wake and records only the main handoff", async () => {
  const { storage, call, claim } = await fixture("agent:window-refill:raised");
  const now = vi.spyOn(Date, "now");
  now.mockReturnValue(Date.now());
  const token = await call("claim");
  expect(token).toMatch(/^\S+$/);
  expect(await call("prepare", token)).toBe("ok\nagent-ended");
  expect(await call("confirm", token)).toBe("");
  expect(await call("claim")).toBe("");
  expect(claim()).toMatchObject({ token, state: "sent-unconfirmed" });

  // An unrelated engine write is no evidence that the dispatcher woke up.
  await storage.update(
    "dispatcher",
    current =>
      current && {
        ...current,
        history: [
          { frame: 0, at: new Date().toISOString(), event: "context_set", actor: "engine" },
        ],
      },
  );
  now.mockReturnValue(Date.now() + 30_000);
  expect(await call("claim")).toBe("fallback");
  expect(claim()).toMatchObject({ token, state: "sent-unconfirmed" });

  const handoff = "agent-main:window-refill:raised";
  const mainToken = await call("claim", undefined, handoff);
  expect(await call("prepare", mainToken, handoff)).toBe("ok");
  expect(await call("confirm", mainToken, handoff)).toBe("ok");
  expect(claim()).toBe(handoff);
  expect(await call("claim")).toBe("");
});

it("observes a dispatcher transition after prepare and suppresses the fallback", async () => {
  const { storage, call, claim } = await fixture();
  const token = await call("claim");
  await call("prepare", token);
  await storage.update(
    "dispatcher",
    current =>
      current && {
        ...current,
        history: [
          { frame: 0, at: new Date().toISOString(), from: "collect", to: "pick", via: "refill" },
        ],
      },
  );
  expect(await call("claim")).toBe("");
  expect(claim()).toBe("agent-moved:window-refill:raised");
  expect(await call("claim", undefined, "agent-main:window-refill:raised")).toBe("");
});
