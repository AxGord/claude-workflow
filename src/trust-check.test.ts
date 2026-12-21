import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { TrustStore, hashContent } from "./trust.js";
import { runTrust, type TrustIO } from "./trust-run.js";

// `wf-trust --check <file>`: the exec-side form of the consent a project workflow's exec states meet,
// asked of a project's script (the recon's facts hook). Strict mode counts only a file's own approval.
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-trust-check-")));
  dirs.push(root);
  const hook = path.join(root, "proj", ".claude", "workflows", "recon-facts");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\necho facts\n", { mode: 0o755 });
  // a headless project: settings and a hook, no workflow YAML of its own
  fs.writeFileSync(path.join(path.dirname(hook), "settings.local.yaml"), "model_table: {}\n");
  const store = new TrustStore(path.join(root, "state", "trusted-workflows.json"));
  const io = (answer = ""): TrustIO & { lines: string[] } => {
    const lines: string[] = [];
    return {
      interactive: answer !== "",
      lines,
      out: l => lines.push(l),
      ask: () => Promise.resolve(answer),
    };
  };
  return { root, hook, store, io, projectDir: path.join(root, "proj") };
}

it("refuses a hook of a project nobody trusted, and says why", async () => {
  const { hook, store, io } = project();
  const out = io();
  expect(await runTrust(["--check", hook], store, out)).toBe(1);
  expect(out.lines.join("\n")).toContain("is not trusted");
});

it("accepts a hook once its project is approved, and refuses it again when the approval is withdrawn", async () => {
  const { root, hook, store, io } = project();
  store.addProject(path.join(root, "proj"));
  expect(await runTrust(["--check", hook], store, io())).toBe(0);
  expect(store.removeProject(path.join(root, "proj"))).toBe(true);
  expect(await runTrust(["--check", hook], store, io())).toBe(1);
});

it("in strict mode only the hook's own approved bytes count, not the project's", async () => {
  const { root, hook, store, io } = project();
  const strict = new TrustStore(store.file, { strict: true });
  strict.addProject(path.join(root, "proj"));
  expect(await runTrust(["--check", hook], strict, io())).toBe(1);
  strict.add(hashContent(fs.readFileSync(hook)), hook);
  expect(await runTrust(["--check", hook], strict, io())).toBe(0);
  fs.appendFileSync(hook, "echo edited\n");
  expect(await runTrust(["--check", hook], strict, io())).toBe(1);
});

it("refuses an unreadable path with exit 2", async () => {
  const { root, store, io } = project();
  expect(await runTrust(["--check", path.join(root, "nope")], store, io())).toBe(2);
});

it("approves the hook of a headless project through the CLI: the script is shown, a typed yes trusts the project, --check follows", async () => {
  const { hook, store, io, projectDir } = project();
  const out = io("yes");
  expect(await runTrust([projectDir], store, out)).toBe(0);
  const shown = out.lines.join("\n");
  expect(shown).toContain("recon-facts");
  expect(shown).toContain("echo facts");
  expect(shown).not.toContain("nothing to approve");
  expect(store.listProjects()).toHaveLength(1);
  expect(await runTrust(["--check", hook], store, io())).toBe(0);
});

it("declining at the prompt approves nothing: the hook stays refused", async () => {
  const { hook, store, io, projectDir } = project();
  expect(await runTrust([projectDir], store, io("no"))).toBe(3);
  expect(await runTrust([projectDir], store, io())).toBe(3);
  expect(await runTrust(["--check", hook], store, io())).toBe(1);
});

it("in strict mode wf-trust approves the hook's exact bytes, per file, and an edit asks again", async () => {
  const { hook, store, io, projectDir } = project();
  const strict = new TrustStore(store.file, { strict: true });
  expect(await runTrust([projectDir], strict, io("yes"))).toBe(0);
  expect(strict.listProjects()).toHaveLength(0);
  expect(strict.list().map(r => r.file)).toEqual([hook]);
  expect(await runTrust(["--check", hook], strict, io())).toBe(0);
  fs.appendFileSync(hook, "echo edited\n");
  expect(await runTrust(["--check", hook], strict, io())).toBe(1);
  expect(await runTrust([hook], strict, io("yes"))).toBe(0);
  expect(await runTrust(["--check", hook], strict, io())).toBe(0);
});

it("says so when a project has neither workflow exec states nor a hook", async () => {
  const { hook, store, io, projectDir } = project();
  fs.rmSync(hook);
  const out = io();
  expect(await runTrust([projectDir], store, out)).toBe(0);
  expect(out.lines.join("\n")).toContain("nothing to approve");
});
