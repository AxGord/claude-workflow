import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { buildApp, serveOnPort } from "./dashboard.js";
import { isOlderBuild, thisEngine, type EngineBuild } from "./engine-build.js";
import type { Loader } from "./loader.js";
import { Storage } from "./storage.js";
import type { SessionState } from "./types.js";

// Two servers of different builds and one dashboard port: newer code takes the port over.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-handover-"));
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const build = (built: number, version = "1.0.0"): EngineBuild => ({
  version,
  built,
  pid: built,
  started: "2026-11-07T10:00:00.000Z",
});

async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

function serve(port: number, engine: EngineBuild, queue?: string): Storage {
  const storage = new Storage(path.join(dir, `state-${engine.built}`));
  storage.engineBuild = engine;
  if (queue) vi.spyOn(storage, "queueFiles").mockReturnValue([queue]);
  stops.push(serveOnPort(buildApp(storage, {} as Loader), port, engine));
  return storage;
}

const url = (port: number, route: string): string => `http://127.0.0.1:${port}${route}`;

async function served(port: number): Promise<number | undefined> {
  try {
    return ((await (await fetch(url(port, "/api/engine"))).json()) as EngineBuild).built;
  } catch {
    return undefined;
  }
}

const handOver = (port: number, body: string, type = "application/json"): Promise<Response> =>
  fetch(url(port, "/api/handover"), {
    method: "POST",
    headers: { "Content-Type": type },
    body,
  });

it("a newer server takes the port from an older one, and its queue answer names its build", async () => {
  const port = await freePort();
  const queue = path.join(dir, "queue.yaml");
  fs.writeFileSync(queue, "batch_size: 1\ntasks: []\n");
  serve(port, build(1000), queue);
  await vi.waitFor(async () => expect(await served(port)).toBe(1000));
  serve(port, build(2000), queue);
  await vi.waitFor(async () => expect(await served(port)).toBe(2000), { timeout: 8000 });
  const res = await fetch(url(port, `/api/queue?file=${encodeURIComponent(queue)}`));
  expect(((await res.json()) as { engine: EngineBuild }).engine).toEqual(build(2000));
});

it("the holder keeps the port for an asker that is not newer, or a body no page can be trusted with", async () => {
  const port = await freePort();
  serve(port, build(2000));
  await vi.waitFor(async () => expect(await served(port)).toBe(2000));
  for (const asker of [build(1000), build(2000)]) {
    expect((await handOver(port, JSON.stringify({ engine: asker }))).status).toBe(409);
  }
  expect((await handOver(port, "{}")).status).toBe(400);
  const form = await handOver(port, JSON.stringify({ engine: build(3000) }), "text/plain");
  expect(form.status).toBe(400);
  expect(await served(port)).toBe(2000);
});

it("a holder that names no build is asked nothing more and keeps the port", async () => {
  const asked: string[] = [];
  const old = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(404, { "Content-Type": "application/json" }).end('{"error":"Unknown"}');
  });
  await new Promise<void>(resolve => old.listen(0, "127.0.0.1", resolve));
  try {
    serve((old.address() as AddressInfo).port, build(2000));
    await vi.waitFor(() => expect(asked).toEqual(["GET /api/engine"]));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(asked).toEqual(["GET /api/engine"]);
  } finally {
    old.closeAllConnections();
    old.close();
  }
});

it("builds are ordered by version before build time", () => {
  expect(isOlderBuild(build(2000, "0.9.0"), build(1000, "0.10.0"))).toBe(true);
  expect(isOlderBuild(build(1000, "0.10.0"), build(2000, "0.9.0"))).toBe(false);
  expect(isOlderBuild(build(1000), build(1000))).toBe(false);
  expect(thisEngine()).toMatchObject({ pid: process.pid });
  expect(thisEngine().built).toBeGreaterThan(0);
});

it("a server process stamps its build on the sessions it writes; another writer adds none", async () => {
  const state = { session_id: "s", stack: [], history: [], context: {} } as unknown as SessionState;
  const reader = new Storage(path.join(dir, "stamp"));
  await reader.write("s", state);
  expect(reader.read("s")?.engine_build).toBeUndefined();
  const server = new Storage(path.join(dir, "stamp"));
  server.engineBuild = build(1000);
  await server.write("s", state);
  expect(reader.read("s")?.engine_build).toEqual(build(1000));
});
