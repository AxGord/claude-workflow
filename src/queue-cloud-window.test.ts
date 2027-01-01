// ENG-CLOUD-WINDOW-PICK: the header's `cloud_slots: N` opens a second window whose lines run in cloud sessions. Without the
// key nothing of it shows: the file, the pick, the summaries and the refusals are what they were. With it the pick fills the
// cloud window first with the lines that may go there, and each window counts its own lines.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hygieneFindings } from "./curator-counts.js";
import { curatorAdmission } from "./curator.js";
import {
  addQueueLine,
  claimQueueLine,
  describeQueue,
  editQueueLine,
  formatMark,
  formatPickSummary,
  LANDS_HERE,
  LANDS_WAIT,
  markQueue,
  pickQueue,
  pickSummaryWindow,
  QUEUE_EXIT,
  readQueue,
  RESERVE_WHY,
  returnFromCloud,
  setQueueHeaderKey,
  takeAwaiting,
} from "./queue.js";
import { cleanupDir } from "./test-helpers.js";
import { formatQueueNext } from "./tools.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});

/** Every line of the project may go to the cloud unless its own keys say otherwise. */
const ALL = "cloud: { lines: { workflow: [default] } }\n";

/** A project with its queue: `settings` is its `.claude/workflows/settings.yaml`, `lines` the YAML of each task's fields. */
function project(head: string, lines: readonly string[], settings?: string) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-second-window-")));
  dirs.push(parent);
  const root = path.join(parent, "app");
  fs.mkdirSync(path.join(root, ".claude", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(parent, "other"));
  if (settings !== undefined)
    fs.writeFileSync(path.join(root, ".claude", "workflows", "settings.yaml"), settings);
  const file = path.join(root, "queue.yaml");
  const body = lines.map(l => `  - { ${l}, difficulty: 3, text: do it }\n`).join("");
  fs.writeFileSync(file, `${head}tasks:\n${body}`);
  return file;
}
/** A line that touches a file of its own; `more` is further keys. */
const line = (id: string, more = "", status = "pending"): string =>
  `id: ${id}, status: ${status}, touches: [ src/${id}.ts ]${more === "" ? "" : `, ${more}`}`;
const inCloud = (id: string, more = ""): string =>
  line(id, `window: cloud${more === "" ? "" : `, ${more}`}`, "running");

const metaOf = (file: string, id: string) => readQueue(file).lines.find(l => l.id === id)!.meta;
const statusOf = (file: string, id: string) => readQueue(file).lines.find(l => l.id === id)!.status;
/** What a dry pick would put where. */
async function would(file: string): Promise<{ here: string[]; cloud: string[] | undefined }> {
  const r = await pickQueue(file, { dryRun: true });
  return { here: r.admitted.map(a => a.id), cloud: r.cloud?.admitted.map(a => a.id) };
}
const cloudWhy = async (file: string): Promise<Record<string, string>> =>
  Object.fromEntries(
    ((await pickQueue(file, { dryRun: true })).cloud?.reasons ?? []).map(r => [r.id, r.why]),
  );

describe("no cloud_slots in the header", () => {
  const LINES = [line("R", "", "running"), line("A"), line("B"), line("C", "after: [ B ]")];

  it("the pick's file, summary, answer and view are what they were, whatever the project's settings say", async () => {
    const file = project("batch_size: 2\noverlap: files\n", LINES, ALL);
    const before = fs.readFileSync(file, "utf8");
    const r = await pickQueue(file);
    const summary =
      `queue ${file}: batch_size 2, running 1 (R), pending 3, admitted 1\n` +
      "  2 lines: window full — first: B, C";
    expect(formatPickSummary(r, true)).toBe(summary);
    expect(formatQueueNext(r, true)).toBe(
      `${summary}\n\nADMITTED (running) A | model: opus | effort: - | repo: ${path.dirname(file)} | difficulty: 3 | kind: feature\ndo it`,
    );
    expect(fs.readFileSync(file, "utf8")).toBe(
      before.replace("id: A, status: pending", "id: A, status: running"),
    );
    expect(Object.keys(r)).not.toContain("cloud");
    expect(JSON.stringify(describeQueue(readQueue(file)))).not.toMatch(/cloud|"window"/u);
  });

  it("settings that do not read are not asked for", async () => {
    const file = project("batch_size: 2\n", LINES, "cloud: { nonsense: 1 }\n");
    expect(formatPickSummary(await pickQueue(file, { dryRun: true }), true)).not.toContain("cloud");
  });

  it("no refusal that lists the known keys names it", async () => {
    const file = project("batch_size: 2\n", LINES);
    const said = await Promise.all([
      addQueueLine(file, { id: "X", difficulty: 1, nope: 1 }).catch(String),
      editQueueLine(file, "A", { nope: "1" }).catch(String),
      setQueueHeaderKey(file, "nope", 1).catch(String),
    ]);
    for (const text of said) {
      expect(text).toMatch(/nope/u);
      expect(text).toMatch(/touches|overlap/u);
      expect(text).not.toMatch(/cloud|\bwindow,/u);
    }
  });
});

describe("which window takes a line", () => {
  it("the cloud window first, then the ordinary one; each counts its own lines", async () => {
    const file = project(
      "batch_size: 2\ncloud_slots: 2\n",
      [line("R", "", "running"), inCloud("K"), line("A"), line("B"), line("C")],
      ALL,
    );
    const r = await pickQueue(file);
    expect(r.cloud?.admitted.map(a => a.id)).toEqual(["A"]);
    expect(r.admitted.map(a => a.id)).toEqual(["B"]);
    expect(r.running).toEqual(["R"]);
    expect(formatPickSummary(r, false)).toBe(
      `queue ${file}: batch_size 2, cloud_slots 2, running 1 (R), in the cloud 1 (K), pending 3, admitted 1\n` +
        "into the cloud window: A (each needs a cloud session; start no session for it here)",
    );
    expect(metaOf(file, "A").window).toBe("cloud");
    expect(metaOf(file, "B").window).toBeUndefined();
    const text = formatQueueNext(r, false);
    expect(text).toContain("ADMITTED (running) TO THE CLOUD WINDOW A |");
    expect(text).toContain("ADMITTED (running) B |");
  });

  it("both windows full: nothing goes anywhere", async () => {
    const file = project(
      "batch_size: 1\ncloud_slots: 1\n",
      [line("R", "", "running"), inCloud("K"), line("A")],
      ALL,
    );
    expect(await would(file)).toEqual({ here: [], cloud: [] });
    expect(await cloudWhy(file)).toEqual({ A: "cloud window full" });
  });

  it("a line of one window takes no slot of the other, reserve and curator included", async () => {
    const file = project(
      "batch_size: 1\nreserve_slots: 1\ncloud_slots: 1\n",
      [
        inCloud("K"),
        line("N"),
        "id: W, status: awaiting, touches: [src/W.ts], human_wait: { since: 2026-11-01T10:00:00.000Z, session: s, state: hold }",
      ],
      ALL,
    );
    expect(await would(file)).toEqual({ here: ["N"], cloud: [] });
    // a config it refuses is read only when a slot is free: the note says the curator got that far
    fs.writeFileSync(
      path.join(path.dirname(file), ".claude", "curator.yaml"),
      "priority: nope\njobs: {}\n",
    );
    const queue = readQueue(file);
    expect(curatorAdmission(queue, { ledger: "" }).note).toMatch(/^curator: not admitted/u);
    const allHere = queue.lines.map(l => ({ ...l, meta: { ...l.meta, window: "" } }));
    expect(curatorAdmission({ ...queue, lines: allHere }, { ledger: "" })).toEqual({});
    await setQueueHeaderKey(file, "reserve_slots", null);
    expect(await takeAwaiting(file, "W", "s")).toBe("taken");
  });

  it("the curator calls no cloud line stuck for having no session here", () => {
    const file = project("batch_size: 1\ncloud_slots: 1\n", [
      inCloud("K"),
      line("R", "", "running"),
    ]);
    const job = { name: "hygiene", bundled: true, every: 10, options: {} };
    const stuck = hygieneFindings(readQueue(file), job, path.dirname(file), new Set())
      .filter(f => f.check === "stuck")
      .map(f => f.id);
    expect(stuck).toEqual(["R"]);
  });

  it("an urgent line and one with a human gate stay here, `cloud: true` or not", async () => {
    const file = project(
      "batch_size: 3\ncloud_slots: 3\n",
      [
        line("U", "priority: urgent, cloud: true"),
        line("G", "human_gate: look, cloud: true"),
        line("H", "priority: high"),
      ],
      ALL,
    );
    expect(await would(file)).toEqual({ here: ["U", "G"], cloud: ["H"] });
  });

  it("`cloud: false` keeps a line here, `cloud: true` lets in one the settings leave out", async () => {
    const lines = [line("A", "cloud: false"), line("B")];
    expect(await would(project("batch_size: 5\ncloud_slots: 5\n", lines, ALL))).toEqual({
      here: ["A"],
      cloud: ["B"],
    });
    const none = project("batch_size: 5\ncloud_slots: 5\n", [line("A"), line("B", "cloud: true")]);
    expect(await would(none)).toEqual({ here: ["A"], cloud: ["B"] });
  });

  it("the settings name workflows and repos; a list left out does not restrict", async () => {
    const lines = [
      line("D"),
      line("W", "workflow: heir"),
      line("O", "repo: other"),
      line("X", "workflow: heir, repo: other"),
    ];
    const cloudOf = async (settings: string) =>
      (await would(project("batch_size: 9\ncloud_slots: 9\n", lines, settings))).cloud;
    expect(await cloudOf("cloud: { lines: { workflow: [default] } }\n")).toEqual(["D", "O"]);
    expect(await cloudOf("cloud: { lines: { workflow: [heir] } }\n")).toEqual(["W", "X"]);
    expect(await cloudOf("cloud: { lines: { repo: [other] } }\n")).toEqual(["O", "X"]);
    expect(await cloudOf("cloud: { lines: { workflow: [heir], repo: [other] } }\n")).toEqual(["X"]);
  });

  it("settings that do not read send no line by default, and the summary says so", async () => {
    const file = project(
      "batch_size: 5\ncloud_slots: 5\n",
      [line("A"), line("B", "cloud: true")],
      "cloud: { lines: {} }\n",
    );
    const r = await pickQueue(file, { dryRun: true });
    expect(r.admitted.map(a => a.id)).toEqual(["A"]);
    expect(r.cloud?.admitted.map(a => a.id)).toEqual(["B"]);
    expect(formatPickSummary(r, false)).toMatch(
      /warning: no line goes to the cloud window by default, .*settings\.yaml.*name `workflow:`, `repo:` or both/u,
    );
  });
});

describe("overlaps are judged across both windows", () => {
  const same = (id: string, more: string, status = "pending") =>
    `id: ${id}, status: ${status}, touches: [src/shared.ts], ${more}`;

  it("a line here keeps an overlapping one out of the cloud, and the other way round", async () => {
    const head = "batch_size: 5\ncloud_slots: 5\n";
    const cloudWaits = project(head, [
      same("R", "cloud: false", "running"),
      same("A", "cloud: true"),
    ]);
    expect(await would(cloudWaits)).toEqual({ here: [], cloud: [] });
    expect((await cloudWhy(cloudWaits)).A).toMatch(/^overlaps R /u);
    const hereWaits = project(head, [
      same("K", "window: cloud", "running"),
      same("A", "cloud: false"),
    ]);
    expect(await would(hereWaits)).toEqual({ here: [], cloud: [] });
    // two lines of one pick, one per window
    const both = project(head, [same("A", "cloud: true"), same("B", "cloud: false")]);
    expect(await would(both)).toEqual({ here: [], cloud: ["A"] });
  });

  it("an exclusive line waits for the cloud's lines of its repo", async () => {
    const file = project("batch_size: 5\ncloud_slots: 5\n", [
      inCloud("K"),
      line("X", "exclusive: true"),
      line("L", "cloud: true"),
    ]);
    expect(await would(file)).toEqual({ here: [], cloud: [] });
    expect((await cloudWhy(file)).L).toBe("held for exclusive X");
  });
});

describe("a pause of either window", () => {
  it("cloud_slots 0: no new line goes to the cloud, the lines there stay there", async () => {
    const file = project("batch_size: 1\ncloud_slots: 0\n", [inCloud("K"), line("A")], ALL);
    expect(await would(file)).toEqual({ here: ["A"], cloud: [] });
    expect((await cloudWhy(file)).A).toBe("cloud window paused (cloud_slots 0)");
    expect(describeQueue(readQueue(file)).cloudSlots).toBe(0);
  });

  it("cloud_hold: no new line goes to the cloud until it is removed", async () => {
    const head = "batch_size: 1\ncloud_slots: 2\ncloud_hold: a question\n";
    const file = project(head, [inCloud("K"), line("A", "cloud: true")], ALL);
    expect((await cloudWhy(file)).A).toBe("cloud window held (cloud_hold: in the header says why)");
    await setQueueHeaderKey(file, "cloud_hold", null);
    expect((await would(file)).cloud).toEqual(["A"]);
  });

  it("batch_size 0 leaves the cloud window open: its lines run, so the run is not over", async () => {
    const file = project("batch_size: 0\ncloud_slots: 1\n", [line("A"), line("B")], ALL);
    const r = await pickQueue(file);
    expect(r.admitted).toEqual([]);
    expect(r.cloud?.admitted.map(a => a.id)).toEqual(["A"]);
    expect(r.code).toBe(QUEUE_EXIT.WAIT);
    expect(formatPickSummary(r, false)).toContain("wait for a line of the cloud window");
    expect((await pickQueue(file)).code).toBe(QUEUE_EXIT.WAIT);
  });

  it("a key taken out of the header leaves the lines the cloud holds out of the ordinary count", async () => {
    const file = project("batch_size: 1\ncloud_slots: 1\n", [inCloud("K"), line("A")], ALL);
    await setQueueHeaderKey(file, "cloud_slots", null);
    expect(await would(file)).toEqual({ here: ["A"], cloud: [] });
  });
});

describe("a line leaves the cloud window", () => {
  const one = (more = "") => project("batch_size: 1\ncloud_slots: 1\n", [inCloud("K", more)], ALL);

  it.each(["done", "released", "dropped"] as const)("%s ends the hold", async to => {
    const file = one();
    await markQueue(file, "K", to, "why");
    expect(metaOf(file, "K").window).toBeUndefined();
  });

  it("a failed line goes back to the cloud on a retry, its earlier session forgotten", async () => {
    const file = one("cloud_started: 2026-05-01T10:00:00Z, cloud_session: x");
    await markQueue(file, "K", "failed");
    expect(describeQueue(readQueue(file)).lines[0]?.window).toBeUndefined();
    const r = await markQueue(file, "K", "running", undefined, { retry: true });
    expect(formatMark(r)).toBe(
      "K: failed → running in the cloud window (start no session here) (difficulty 3 → 4)",
    );
    expect(describeQueue(readQueue(file)).lines[0]?.window).toBe("cloud");
    expect(metaOf(file, "K").cloud_started).toBeUndefined();
    expect(metaOf(file, "K").cloud_session).toBeUndefined();
  });

  it.each([
    ["it may no longer go there", { cloud: false }, false],
    ["a session of this machine takes the retry", {}, true],
  ])("a retry runs here when %s", async (_why, set, session) => {
    const file = one();
    await markQueue(file, "K", "failed");
    if (Object.keys(set).length > 0) await editQueueLine(file, "K", set);
    await markQueue(file, "K", "running", undefined, {
      retry: true,
      ...(session ? { session: { id: "s1", legacyOwner: () => undefined } } : {}),
    });
    expect(statusOf(file, "K")).toBe("running");
    expect(metaOf(file, "K").window).toBeUndefined();
  });

  it("a task session of this machine that claims the line takes it into the ordinary window", async () => {
    const file = one("claim_session: s1");
    await claimQueueLine(file, "K", "s1");
    expect(metaOf(file, "K")).toMatchObject({ claim_session: "s1" });
    expect(metaOf(file, "K").window).toBeUndefined();
  });

  it("a returned result: pending with `cloud_result:`, admitted here, never into the cloud again", async () => {
    const file = one("cloud: true");
    await returnFromCloud(file, "K", "cloud/K-result");
    expect(statusOf(file, "K")).toBe("pending");
    expect(metaOf(file, "K")).toMatchObject({ cloud_result: "cloud/K-result" });
    expect((await cloudWhy(file)).K).toBe("its cloud result is back: it lands here");
    const r = await pickQueue(file);
    expect(r.admitted.map(a => a.id)).toEqual(["K"]);
    expect(metaOf(file, "K").window).toBeUndefined();
    // released, or failed and retried, it still has its result: only the land is left
    await markQueue(file, "K", "released");
    expect(await would(file)).toEqual({ here: ["K"], cloud: [] });
    await expect(returnFromCloud(file, "K", "x")).rejects.toThrow(/does not hold it/u);
  });
});

describe("why a line is not in the cloud window", () => {
  const LINES = [
    line("URG", "priority: urgent"),
    line("KEEP", "cloud: false"),
    line("GATE", "human_gate: look"),
    line("DEP", "after: [URG]"),
    ...["W1", "W2", "W3", "W4", "W5", "W6"].map(id => line(id, "workflow: heir")),
  ];

  it("a dry run with --explain says it for each line", async () => {
    const file = project("batch_size: 1\ncloud_slots: 5\n", LINES, ALL);
    const r = await pickQueue(file, { dryRun: true });
    const text = formatPickSummary(r, true);
    expect(text.slice(text.indexOf("  not in the cloud window:"))).toBe(
      [
        "  not in the cloud window:",
        "    URG: urgent lines run here",
        "    KEEP: cloud: false",
        "    GATE: human_gate: look is answered here",
        "    DEP: the reason above",
        "    6 lines: workflow heir is not in the settings' cloud.lines.workflow — W1, W2, W3, W4, W5, W6",
      ].join("\n"),
    );
    expect(text).toContain("  DEP: after: URG (pending)");
    expect(formatPickSummary(r, "all")).toContain("    DEP: after: URG (pending)");
    expect(formatPickSummary(r, false)).not.toContain("not in the cloud window");
  });

  it("a real pick names the first lines of a shared reason", async () => {
    const file = project("batch_size: 1\ncloud_slots: 5\n", LINES, ALL);
    expect(formatPickSummary(await pickQueue(file), true)).toContain(
      "cloud.lines.workflow — W1, W2, W3, W4, W5 …",
    );
  });
});

describe("the keys", () => {
  it("cloud_slots is a header key; the summary's window reads back", async () => {
    const file = project("batch_size: 1\nreserve_slots: 2\n", [line("A")]);
    expect((await setQueueHeaderKey(file, "cloud_slots", 3)).to).toBe(3);
    expect(readQueue(file).cloudSlots).toBe(3);
    const text = formatPickSummary(await pickQueue(file, { dryRun: true }), false);
    expect(pickSummaryWindow(text)).toEqual({ batchSize: 1, reserveSlots: 2, cloudSlots: 3 });
    await expect(setQueueHeaderKey(file, "cloud_slots", -1)).rejects.toThrow(/whole number ≥ 0/u);
    await setQueueHeaderKey(file, "cloud_slots", null);
    expect(fs.readFileSync(file, "utf8")).not.toContain("cloud");
  });

  it("`cloud: false` is kept on a line, another value refused; the engine's keys are never set by hand", async () => {
    const file = project("batch_size: 1\n", [line("A")]);
    await addQueueLine(file, { id: "N", difficulty: 1, text: "x", cloud: false });
    expect(metaOf(file, "N").cloud).toBe("false");
    await editQueueLine(file, "A", { cloud: "no" });
    expect(metaOf(file, "A").cloud).toBe("false");
    await editQueueLine(file, "A", { cloud: "" });
    expect(metaOf(file, "A").cloud).toBeUndefined();
    await expect(editQueueLine(file, "A", { cloud: "maybe" })).rejects.toThrow(/true or false/u);
    for (const key of ["window", "cloud_result"]) {
      await expect(editQueueLine(file, "A", { [key]: "cloud" })).rejects.toThrow(/by the engine/u);
      await expect(addQueueLine(file, { id: "Z", difficulty: 1, [key]: "cloud" })).rejects.toThrow(
        /by the engine/u,
      );
    }
  });
});

describe("a returned result lands first", () => {
  /** A pending line whose cloud run gave its result. */
  const back = (id: string, more = ""): string =>
    line(id, `cloud_result: cloud/${id}${more === "" ? "" : `, ${more}`}`);
  const admitted = async (file: string) => (await would(file)).here;
  const whyHere = async (file: string): Promise<Record<string, string>> =>
    Object.fromEntries((await pickQueue(file, { dryRun: true })).reasons.map(r => [r.id, r.why]));

  it("before a high line that stands earlier in the file, whatever its own priority", async () => {
    const file = project("batch_size: 1\n", [
      line("H", "priority: high"),
      back("K", "priority: low"),
    ]);
    expect(await admitted(file)).toEqual(["K"]);
    const view = describeQueue(readQueue(file));
    expect(view.next).toEqual([{ id: "K", wait: LANDS_HERE }, { id: "H" }]);
    expect(view.lines.map(l => [l.id, l.pickOrder])).toEqual([
      ["H", 1],
      ["K", 0],
    ]);
  });

  it("it takes a reserve slot with the window full; a high line does not", async () => {
    const file = project("batch_size: 1\nreserve_slots: 1\n", [
      line("R", "", "running"),
      line("H", "priority: high"),
      back("K"),
    ]);
    const r = await pickQueue(file);
    expect(r.admitted.map(a => [a.id, a.reserve])).toEqual([["K", true]]);
    // the result took the reserve slot, so none is left for anyone
    expect(r.reasons).toEqual([{ id: "H", why: "window full" }]);
    // with no result there, the free reserve slot is not a high line's
    await markQueue(file, "K", "done");
    expect(await whyHere(file)).toEqual({ H: RESERVE_WHY });
  });

  it("with the window closed the summary names who uses the reserve", async () => {
    const file = project("batch_size: 0\nreserve_slots: 1\n", [back("K")]);
    const r = await pickQueue(file, { dryRun: true });
    expect(r.admitted.map(a => a.id)).toEqual(["K"]);
    expect(formatPickSummary(r, false)).toContain(
      "answered waits, urgent lines and returned cloud results use the reserve",
    );
  });

  it("an urgent line still goes first", async () => {
    const file = project("batch_size: 1\n", [back("K"), line("U", "priority: urgent")]);
    expect(await admitted(file)).toEqual(["U"]);
  });

  it("overlap and after: still hold it", async () => {
    const file = project("batch_size: 3\nreserve_slots: 1\n", [
      "id: R, status: running, touches: [ src/same.ts ]",
      "id: K, status: pending, cloud_result: cloud/K, touches: [ src/same.ts ]",
      back("L", "after: [ R ]"),
      line("H"),
    ]);
    expect(await admitted(file)).toEqual(["H"]);
    const why = await whyHere(file);
    expect(why.K).toMatch(/^overlaps R /u);
    expect(why.L).toBe("after: R (running)");
  });

  it("two land at once: the next ones wait and leave the slots to other work", async () => {
    const file = project("batch_size: 3\nreserve_slots: 1\n", [
      back("R", "priority: normal").replace("status: pending", "status: running"),
      line("H", "priority: high"),
      line("N"),
      back("K1"),
      back("K2"),
      back("K3"),
    ]);
    const r = await pickQueue(file, { dryRun: true });
    expect(r.admitted.map(a => a.id)).toEqual(["K1", "H"]);
    expect(r.reasons).toEqual([
      // the reserve slot is still free, and N may not have it
      { id: "N", why: RESERVE_WHY },
      { id: "K2", why: LANDS_WAIT },
      { id: "K3", why: LANDS_WAIT },
    ]);
    expect(formatPickSummary(r, true)).toContain(`  2 lines: ${LANDS_WAIT} — first: K2, K3`);
    // a mark by hand is not held
    await markQueue(file, "K2", "running");
    expect(statusOf(file, "K2")).toBe("running");
  });

  it("a resumed result counts among the two", async () => {
    const wait =
      "human_wait: { since: 2027-01-01, session: s, state: ask, question: q, answered: 2027-01-01 }";
    const file = project("batch_size: 4\n", [
      back("A", wait).replace("status: pending", "status: awaiting"),
      back("K1"),
      back("K2"),
    ]);
    expect(await admitted(file)).toEqual(["A", "K1"]);
  });

  it.each([
    ["batch_size: 1\n", ["K1"]],
    ["batch_size: 2\n", ["K1", "H"]],
    ["batch_size: 1\nreserve_slots: 1\n", ["K1"]],
    ["batch_size: 3\n", ["K1", "K2", "H"]],
  ])("results never take the last of the slots there are: %j", async (head, here) => {
    const file = project(head, [line("H", "priority: high"), back("K1"), back("K2"), back("K3")]);
    expect(await admitted(file)).toEqual(here);
  });

  it("an urgent result is not held by the bound, and counts among the two", async () => {
    const file = project("batch_size: 4\n", [
      back("K1"),
      back("K2"),
      back("U1", "priority: urgent"),
      back("U2", "priority: urgent"),
      back("U3", "priority: urgent"),
    ]);
    expect(await admitted(file)).toEqual(["U1", "U2", "U3"]);
    expect((await whyHere(file)).K1).toBe(LANDS_WAIT);
  });

  it("--explain-all names it, on an admitted line and on one kept out", async () => {
    const file = project("batch_size: 2\n", [
      "id: R, status: running, touches: [ src/same.ts ]",
      "id: K, status: pending, cloud_result: cloud/K, touches: [ src/same.ts ]",
      back("L"),
      line("H"),
    ]);
    const r = await pickQueue(file, { dryRun: true });
    const text = formatPickSummary(r, "all");
    expect(text).toContain(`  L: ${LANDS_HERE}\n`);
    expect(text).toMatch(/ {2}K: overlaps R \(.*\) \(its cloud result is back: it lands here\)\n/u);
    expect(text).toContain("  H: window full");
    expect(formatPickSummary(r, true)).not.toContain(`  L: ${LANDS_HERE}`);
  });

  it("the plan pane's Next keeps it at the top, with the reason", async () => {
    const file = project("batch_size: 1\n", [
      line("R", "", "running"),
      line("H", "priority: high"),
      back("K", "priority: low"),
    ]);
    const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as {
      queueView: (file: string, api: unknown) => unknown;
    };
    const { planLayout } = (await import("../hooks/pane-view.ts")) as unknown as {
      planLayout: (q: unknown) => { next: { ids: string[] }[] };
    };
    const api = JSON.parse(JSON.stringify(describeQueue(readQueue(file)))) as unknown;
    expect(planLayout(queueView("/q", api)).next.flatMap(g => g.ids)).toEqual(["K", "H"]);
  });
});
