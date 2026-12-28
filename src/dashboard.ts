import { codexWaitLine } from "./codex-wait.js";
import express from "express";
import type { Server } from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Storage } from "./storage.js";
import type { Loader } from "./loader.js";
import type { SessionState } from "./types.js";
import type { WfEvent } from "./event-log.js";
import { describeWorkflows } from "./workflow-describe.js";
import { Pool, poolSnapshot, projectNameOf, resolvePoolDir } from "./pool.js";
import { ledgerEntry } from "./ledger.js";
import { measureSpend, subtreeOf } from "./spend.js";
import { buildCost } from "./calibration.js";
import { buildTimeline, localDay } from "./timeline.js";
import { describeQueue, readQueue, QueueError } from "./queue.js";
import { withCloudSteps } from "./cloud-status.js";
import { recordHumanAnswer, type RecordedAnswer } from "./human-wait.js";
import { stateDir } from "./workflow-dirs.js";
import type { AgentSign } from "./engine.js";
import { isOlderBuild, parseEngineBuild, thisEngine, type EngineBuild } from "./engine-build.js";

/** How long a server waits before it tries a taken port again. */
const PORT_RETRY_MS = 20_000;
/** The wait after the holder of the port agreed to give it up. */
const HANDOVER_RETRY_MS = 250;
/** How long the holder of the port has to say which build it is. */
const HOLDER_ANSWER_MS = 5_000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** An operator file in the state directory: state name -> stage group, over the timeline's defaults. */
const TIMELINE_GROUPS_FILE = "timeline-groups.conf";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The compiled route table the page imports as `/routes.js` (a test serves a transpiled copy instead). */
const ROUTES_MODULE = path.join(__dirname, "dashboard-routes.js");

/** The live map's pure modules, compiled beside the route table and served under these names. */
const MAP_MODULES = ["event-fold.js", "map-layout.js"] as const;

/** The brand's single source (scripts/brand.mjs: the name and the favicon the site and the README banner are drawn from), loaded once; the script sits beside `build/` in the package and `src/` in a checkout. */
interface Brand {
  NAME: string;
  faviconSvg(): string;
}
let brandModule: Promise<Brand> | undefined;
function loadBrand(): Promise<Brand> {
  brandModule ??= import(
    pathToFileURL(path.resolve(__dirname, "..", "scripts", "brand.mjs")).href
  ) as Promise<Brand>;
  return brandModule;
}

export function buildApp(
  storage: Storage,
  loader: Loader,
  routesModule: string = ROUTES_MODULE,
  pool: Pool = new Pool(resolvePoolDir()),
  answer: (id: string, route: string, text: string) => Promise<RecordedAnswer> = (
    id,
    route,
    text,
  ) => recordHumanAnswer(storage, id, route, text, "dashboard"),
  signs: (queueFile: string) => Record<string, AgentSign> = () => ({}),
  stateDirectory: string = stateDir(),
): express.Express {
  const app = express();
  app.use(express.json());
  const engine = storage.engineBuild ?? thisEngine();

  app.get("/api/engine", (_req, res) => {
    res.json(engine);
  });

  // A server of newer code asks for the port: this one closes its listener, its MCP side goes on. Loopback
  // and a JSON body only, so no web page can send it.
  app.post("/api/handover", (req, res) => {
    const release = app.locals["release"] as (() => void) | undefined;
    const asker = parseEngineBuild((req.body as { engine?: unknown } | undefined)?.engine);
    if (!LOOPBACK.has(req.socket.remoteAddress ?? "") || !req.is("application/json") || !asker) {
      res.status(400).json({ error: "a loopback JSON body {engine} is required" });
      return;
    }
    if (!release || !isOlderBuild(engine, asker)) {
      res.status(409).json({ error: "this server is not older than the asker" });
      return;
    }
    res.on("finish", release);
    res.json({ released: true });
  });

  const withCodexWait = (s: SessionState) => ({
    ...s,
    codexWait: codexWaitLine(s.stack[s.active_frame]?.current_state, s.context),
  });

  // API endpoints
  app.get("/api/sessions", (_req, res) => {
    const sessions = storage.readAll().map(s => ({
      ...withCodexWait(s),
      project: s.context?.project ?? projectNameOf(s.context?.cwd),
    }));
    res.json(sessions);
  });

  app.get("/api/session/:id", (req, res) => {
    const session = storage.read(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json(withCodexWait(session));
  });

  app.get("/api/workflows", (_req, res) => {
    res.json(describeWorkflows(loader.getAll()));
  });

  // The event log of the server process that holds the dashboard port. A reader resumes with
  // `since` = `<run>:<seq>` (or a bare seq of this run); a position of another run counts as 0.
  app.get("/api/events", (req, res) => {
    const log = storage.events;
    res.json({ run: log.run, events: log.since(log.resumeFrom(req.query.since)) });
  });

  // Server-sent events: replays after `since` (or Last-Event-ID), then streams; `id:` is the seq.
  app.get("/api/events/stream", (req, res) => {
    const log = storage.events;
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    const send = (e: WfEvent): void => {
      res.write(`id: ${e.run}:${e.seq}\nevent: wf\ndata: ${JSON.stringify(e)}\n\n`);
    };
    let last = Math.max(log.resumeFrom(req.query.since), log.resumeFrom(req.get("last-event-id")));
    // subscribe first, then replay: nothing between the two is lost, and `last` drops the overlap
    const unsub = log.subscribe(e => {
      if (e.seq > last) {
        last = e.seq;
        send(e);
      }
    });
    for (const e of log.since(last)) {
      if (e.seq > last) {
        last = e.seq;
        send(e);
      }
    }
    const beat = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(beat);
      unsub();
    });
  });

  app.get("/api/queues", (_req, res) => {
    res.json(storage.queueFiles());
  });

  // Only a file some session names is readable: the endpoint is not a file server.
  app.get("/api/queue", (req, res) => {
    const file = typeof req.query.file === "string" ? req.query.file : "";
    if (!storage.queueFiles().includes(file)) {
      res.status(404).json({ error: "Queue not named by any session" });
      return;
    }
    try {
      const view = describeQueue(readQueue(file));
      const silent = signs(file);
      res.json({
        ...view,
        engine,
        lines: withCloudSteps(stateDirectory, file, view.lines).map(l =>
          silent[l.id] ? { ...l, sign: silent[l.id] } : l,
        ),
      });
    } catch (err) {
      res.status(err instanceof QueueError ? 422 : 500).json({ error: (err as Error).message });
    }
  });

  // The cost rows of the named queue lines from the whole ledger (the plan pane cannot read the ledger itself: the plugin API refuses a file over 4 MiB). JSON lines, one per ledger row; ids are comma-separated.
  app.get("/api/ledger-rows", (req, res) => {
    const tasks =
      typeof req.query.tasks === "string" ? req.query.tasks.split(",").filter(t => t !== "") : [];
    res.type("text/plain").send(storage.readLedgerTaskRows(tasks).join("\n"));
  });

  // The Timeline tab: the day's task pipelines cut into segments by state, from the session files and the ledger.
  app.get("/api/timeline", (req, res) => {
    const now = Date.now();
    const day = typeof req.query.day === "string" ? req.query.day : localDay(now);
    const raw = storage.readStateJson(TIMELINE_GROUPS_FILE);
    const groups: Record<string, string> = {};
    if (raw !== null && typeof raw === "object")
      for (const [k, v] of Object.entries(raw)) if (typeof v === "string") groups[k] = v;
    const root =
      typeof req.query.root === "string" && req.query.root !== "" ? req.query.root : undefined;
    const timeline = buildTimeline({
      sessions: storage.readAll(),
      ledger: storage.readLedger(),
      day,
      ...(root !== undefined ? { root } : {}),
      now,
      groups,
    });
    if (timeline === null) {
      res.status(400).json({ error: "day must be YYYY-MM-DD" });
      return;
    }
    res.json(timeline);
  });

  // The Pool tab: the machine-wide pool through the pool module, as `pool_status` reads it (one measured pass).
  // `?counts=1` is the cheap read for a label (`budget`, `held` of one plain pass, no measuring window).
  app.get("/api/pool", async (req, res) => {
    try {
      if (req.query.counts === "1") {
        const { budget, held } = poolSnapshot(await pool.status());
        res.json({ budget, held });
        return;
      }
      res.json(poolSnapshot(await pool.measuredStatus()));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // The Cost tab: tokens and USD per finished task pipeline in a day range, from the ledger and the calibration price table.
  app.get("/api/cost", (req, res) => {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const today = localDay(Date.now());
    const q = (k: string): string => {
      const v = req.query[k];
      return typeof v === "string" ? v : "";
    };
    const from = q("from") || today;
    const to = q("to") || from;
    if (!day.test(from) || !day.test(to) || from > to) {
      res.status(400).json({ error: "from and to must be YYYY-MM-DD, from <= to" });
      return;
    }
    res.json(buildCost(storage.readLedger(), from, to));
  });

  // The owner's answer to a human wait, from the Plan page's `Awaiting you` section: JSON `{route, text}` (a JSON body
  // needs a CORS preflight a foreign page cannot pass, so a link elsewhere cannot answer for the owner).
  app.post("/api/session/:id/answer", async (req, res) => {
    const body = (req.body ?? {}) as { route?: unknown; text?: unknown };
    if (!req.is("application/json") || typeof body.route !== "string") {
      res.status(400).json({ error: "a JSON body {route, text} is required" });
      return;
    }
    try {
      const text = typeof body.text === "string" ? body.text : "";
      const r = await answer(req.params.id, body.route, text);
      res.json({ session_id: r.session.session_id, route: body.route, note: r.note });
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  // Abandon a session via REST (used by SessionEnd hook)
  app.post("/api/session/:id/abandon", async (req, res) => {
    try {
      const session = storage.read(req.params.id);
      if (!session) {
        res.status(404).json({ error: "Session not found" });
        return;
      }

      // Idempotent: already inactive — return current outcome
      if (session.stack.length === 0) {
        res.json({ session_id: session.session_id, outcome: session.outcome ?? "completed" });
        return;
      }

      const now = new Date().toISOString();
      const updated: SessionState = {
        ...session,
        stack: [],
        active_frame: -1,
        updated_at: now,
        history: [...session.history, { frame: session.active_frame, event: "abandon", at: now }],
        outcome: "abandoned",
      };

      await storage.write(session.session_id, updated);
      await storage
        .appendLedger(
          ledgerEntry(
            updated,
            measureSpend(subtreeOf(updated, storage.readAll()), updated.started_at, now),
          ),
        )
        .catch(err => console.error(`Ledger append failed for ${session.session_id}:`, err));
      res.json({ session_id: session.session_id, outcome: "abandoned" });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Serve dagre from node_modules (works both in dev and when installed as a dependency)
  const require = createRequire(import.meta.url);
  const dagrePath = require.resolve("@dagrejs/dagre/dist/dagre.min.js");
  app.get("/dagre.min.js", (_req, res) => {
    res.sendFile(dagrePath);
  });

  // The route table the page's router imports (src/dashboard-routes.ts, compiled beside this file).
  app.get("/routes.js", (_req, res) => {
    res.sendFile(routesModule);
  });

  // The live map's fold and layout (src/event-fold.ts, src/map-layout.ts), compiled beside the route table.
  for (const name of MAP_MODULES) {
    app.get(`/${name}`, (_req, res) => {
      res.sendFile(path.join(path.dirname(routesModule), name));
    });
  }

  // An unknown /api path is a JSON 404, never the page.
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Unknown API endpoint" });
  });

  // Express errors, including malformed JSON request bodies, must stay JSON for API clients.
  app.use(
    "/api",
    (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const status = (err as { status?: unknown })?.status;
      res
        .status(typeof status === "number" && status >= 400 && status < 600 ? status : 500)
        .json({ error: err instanceof Error ? err.message : String(err) });
    },
  );

  // The tab icon is the site's favicon, drawn by the same function that writes docs/public/favicon.svg.
  app.get("/favicon.svg", async (_req, res) => {
    try {
      res.type("image/svg+xml").send((await loadBrand()).faviconSvg());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Serve dashboard HTML: every view has a real path (src/dashboard-routes.ts), so any GET that is
  // not a static file answers the page and the page's router picks the view.
  const dashboardDir = path.resolve(__dirname, "..", "dashboard");
  // The page carries the brand's name as `{{BRAND}}` (title and heading), filled from scripts/brand.mjs.
  const sendPage = async (_req: express.Request, res: express.Response): Promise<void> => {
    try {
      const html = fs.readFileSync(path.join(dashboardDir, "index.html"), "utf8");
      res.type("html").send(html.replaceAll("{{BRAND}}", (await loadBrand()).NAME));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  };
  app.get("/index.html", sendPage);
  app.use(express.static(dashboardDir, { index: false }));
  app.get("*", sendPage);

  return app;
}

/**
 * Asks the server holding the port to give it up when it runs older code; true when it agreed. A holder that
 * names no build (older than the hand-over) keeps the port, and the plan pane says whose answers it draws.
 */
async function askForPort(host: string, port: number, engine: EngineBuild): Promise<boolean> {
  const address = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const base = `http://${address.includes(":") ? `[${address}]` : address}:${port}`;
  try {
    const signal = AbortSignal.timeout(HOLDER_ANSWER_MS);
    const holder = parseEngineBuild(await (await fetch(`${base}/api/engine`, { signal })).json());
    if (!holder || !isOlderBuild(holder, engine)) return false;
    const res = await fetch(`${base}/api/handover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine }),
      signal,
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Serves `app` on the port as soon as it can, and again after giving it up to newer code; returns the stop. */
export function serveOnPort(app: express.Express, port: number, engine: EngineBuild): () => void {
  const host = process.env.DASHBOARD_HOST || "127.0.0.1";
  let server: Server | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const close = (): void => {
    delete app.locals["release"];
    server?.close();
    server?.closeAllConnections();
  };
  const later = (ms: number): void => {
    if (!stopped) timer = setTimeout(listen, ms);
  };
  const listen = (): void => {
    const current = app.listen(port, host);
    server = current;
    current.on("listening", () => {
      console.error(`Dashboard running at http://localhost:${port}`);
      app.locals["release"] = () => {
        console.error(`Dashboard port ${port} handed over to a newer engine`);
        close();
        later(PORT_RETRY_MS);
      };
    });
    current.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        console.error(`Dashboard port ${port} in use — retrying in 20s`);
        void askForPort(host, port, engine)
          .then(released => later(released ? HANDOVER_RETRY_MS : PORT_RETRY_MS))
          .catch(err => console.error("Dashboard error:", err));
      } else {
        console.error(`Dashboard error: ${err.message}`);
      }
    });
  };
  listen();
  return () => {
    stopped = true;
    clearTimeout(timer);
    close();
  };
}

export function createDashboard(
  storage: Storage,
  loader: Loader,
  port: number,
  answer: NonNullable<Parameters<typeof buildApp>[4]>,
  signs?: Parameters<typeof buildApp>[5],
): () => void {
  const app = buildApp(storage, loader, undefined, undefined, answer, signs);
  return serveOnPort(app, port, storage.engineBuild ?? thisEngine());
}
