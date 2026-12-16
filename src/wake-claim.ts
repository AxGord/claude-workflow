import { randomUUID } from "node:crypto";
import { OWNER_START_KEY, ownerAlive, processStart } from "./process.js";

export type WakeAction = "claim" | "prepare" | "release" | "confirm";

export interface WakeClaim {
  key: string;
  token: string;
  pid: number;
  start?: string;
  state?: "sent-unconfirmed";
  dispatcher?: { agent: string; history: number; deadline: number };
}

// Call under the wake record's lock. The pane launches the CLI directly, so its parent holds the claim.
export function changeWakeClaim(
  saved: unknown,
  action: WakeAction,
  key: string,
  token?: string,
  ownerPid?: number,
): { claim: WakeClaim | string | undefined; reply: string } | undefined {
  const claim = saved && typeof saved === "object" ? (saved as WakeClaim) : undefined;
  if (action === "claim") {
    const previous = claim?.key === key ? claim : undefined;
    if (
      saved === key ||
      (previous && ownerAlive({ claude_code_pid: previous.pid, [OWNER_START_KEY]: previous.start }))
    )
      return;
    const pid = process.ppid;
    const start = processStart(pid);
    const next = { key, token: randomUUID(), pid, start };
    return { claim: next, reply: next.token };
  }
  if (claim?.key !== key || claim.token !== token) return;
  if (action === "release") return { claim: undefined, reply: "ok" };
  if (action === "confirm")
    return claim.state === "sent-unconfirmed" ? { claim: key, reply: "ok" } : undefined;
  // The pane prepares from the running delivery callback, before submitting.
  // If the sender dies before acknowledgment, the next pane retries the same wake.
  const pid = ownerPid && ownerAlive({ claude_code_pid: ownerPid }) ? ownerPid : claim.pid;
  return {
    claim: { ...claim, pid, start: processStart(pid), state: "sent-unconfirmed" },
    reply: "ok",
  };
}
