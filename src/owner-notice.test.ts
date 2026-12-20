import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));
import { cliReport } from "./session-cli.js";

// The plan pane announces a human wait to the owner once. `claim-owner-notice` is the durable record
// that keeps a restarted module and a second window from announcing it again.

const dirs: string[] = [];
const stateDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-owner-notice-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const claim = (dir: string, ...wait: string[]) => cliReport(["claim-owner-notice", dir, ...wait]);

it("hands one wait's record to one claimant, and a later wait of the same line is new", async () => {
  const dir = stateDir();
  expect(await claim(dir, "ASK-1", "s-1", "1000")).toBe("claimed");
  expect(await claim(dir, "ASK-1", "s-1", "1000")).toBe("");
  expect(await claim(dir, "ASK-1", "s-1", "2000")).toBe("claimed");
  expect(await claim(dir, "ASK-1", "s-2", "1000")).toBe("claimed");
  expect(await claim(dir, "ASK-2", "s-1", "1000")).toBe("claimed");
});

it("two claimants racing for one wait: exactly one wins", async () => {
  const dir = stateDir();
  const wins = (
    await Promise.all(Array.from({ length: 8 }, () => claim(dir, "ASK-1", "s-1", "1000")))
  ).filter(r => r === "claimed");
  expect(wins).toHaveLength(1);
});

it("a released record can be claimed again", async () => {
  const dir = stateDir();
  expect(await claim(dir, "ASK-1", "s-1", "1000")).toBe("claimed");
  expect(await cliReport(["release-owner-notice", dir, "ASK-1", "s-1", "1000"])).toBe("");
  expect(await claim(dir, "ASK-1", "s-1", "1000")).toBe("claimed");
});

it("drops records older than a month on a claim, keeps newer ones", async () => {
  const dir = stateDir();
  await claim(dir, "OLD", "s", "1");
  await claim(dir, "NEW", "s", "1");
  const records = path.join(dir, "owner-notified");
  const [old] = fs.readdirSync(records);
  const aged = new Date(Date.now() - 31 * 24 * 3600 * 1000);
  fs.utimesSync(path.join(records, old), aged, aged);
  await claim(dir, "TRIGGER", "s", "1");
  expect(fs.readdirSync(records)).toHaveLength(2);
  expect(fs.existsSync(path.join(records, old))).toBe(false);
});

it("refuses a claim with a missing field", async () => {
  await expect(cliReport(["claim-owner-notice", stateDir(), "ASK-1", "s-1"])).rejects.toThrow(
    /usage/,
  );
});
