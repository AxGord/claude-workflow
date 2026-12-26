import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { buildApp } from "./dashboard.js";
import { Storage } from "./storage.js";
import type { Loader } from "./loader.js";
import type { SessionState } from "./types.js";

it("serves the queue when a listed session disappears during its read", async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".queue-race-"));
  const storage = new Storage(path.join(dir, "state"));
  const queue = path.join(dir, "queue.yaml");
  fs.writeFileSync(
    queue,
    "batch_size: 1\ntasks:\n  - {id: A, status: pending, repo: /tmp, text: a}\n",
  );
  const session = {
    session_id: "keeper",
    stack: [],
    active_frame: -1,
    history: [],
    overrides: {},
    context: { queue_file: queue },
  } as unknown as SessionState;
  await storage.write("keeper", session);
  await storage.write("vanishing", { ...session, session_id: "vanishing" });
  const victim = path.join(dir, "state", "vanishing.json");
  const exists = fs.existsSync.bind(fs);
  const spy = vi.spyOn(fs, "existsSync").mockImplementation(p => {
    const found = exists(p);
    if (p === victim && found) fs.unlinkSync(victim);
    return found;
  });
  const server = buildApp(storage, {} as Loader).listen(0, "127.0.0.1");
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(
      `http://127.0.0.1:${port}/api/queue?file=${encodeURIComponent(queue)}`,
    );
    const body = await response.text();
    console.log(
      `GET /api/queue after session deletion: ${response.status} ${response.headers.get("content-type")}\n${body}`,
    );
    expect(response.status).toBe(200);
    expect((JSON.parse(body) as { lines: unknown }).lines).toMatchObject([{ id: "A" }]);
  } finally {
    spy.mockRestore();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reports a persistently corrupt session by name as a JSON error", async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".queue-corrupt-"));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, "broken.json"), "{invalid");
  const server = buildApp(new Storage(stateDir), {} as Loader).listen(0, "127.0.0.1");
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/queue?file=anything`);
    const body = await response.text();
    console.log(
      `GET /api/queue with corrupt session: ${response.status} ${response.headers.get("content-type")}\n${body}`,
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    const { error } = JSON.parse(body) as { error: string };
    expect(error).toMatch(/^Cannot read session broken: (?!Cannot read)/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("returns JSON and the actual status for malformed API requests", async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".api-error-"));
  const server = buildApp(new Storage(dir), {} as Loader).listen(0, "127.0.0.1");
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/session/x/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{invalid",
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(((await response.json()) as { error: string }).error).toMatch(/JSON|property/i);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
