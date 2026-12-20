import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decideTrustWrite } from "./trust-write-gate.js";

// A path as Git Bash is given it in a command: `C:/x/y`. An unquoted backslash path is mangled by the shell, so no agent writes one.
const sh = (p: string): string => p.replace(/\\/g, "/");

// The guard's decision on the forms it names (and the ones it must leave alone), in a scratch home.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-trust-write-")));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const HOME = path.join(scratch, "home");
const STATE = path.join(HOME, ".claude", "workflow-state");
const GLOBAL = path.join(HOME, ".claude", "workflows");
const PROJECT = path.join(scratch, "proj");
for (const d of [STATE, GLOBAL, path.join(PROJECT, ".claude", "workflows")])
  fs.mkdirSync(d, { recursive: true });
const TRUST = path.join(STATE, "trusted-workflows.json");
const env = { HOME, STATE_DIR: STATE, WORKFLOW_DIR: GLOBAL } as NodeJS.ProcessEnv;

const bash = (command: string, e: NodeJS.ProcessEnv = env, cwd = PROJECT) =>
  decideTrustWrite({ tool_name: "Bash", cwd, tool_input: { command } }, e)?.permissionDecision;
const tool = (name: string, key: string, file: string, cwd = PROJECT) =>
  decideTrustWrite({ tool_name: name, cwd, tool_input: { [key]: file } }, env)?.permissionDecision;

describe("trust-write-gate: forms asked", () => {
  it.each([
    ["MultiEdit", "file_path"],
    ["Write", "file_path"],
    ["NotebookEdit", "notebook_path"],
  ])("%s of the trust record", (name, key) => {
    expect(tool(name, key, TRUST)).toBe("deny");
  });

  it("a relative file_path resolves against the payload cwd", () => {
    expect(
      tool("Write", "file_path", "../home/.claude/workflow-state/trusted-workflows.json", PROJECT),
    ).toBe("deny");
    expect(tool("Write", "file_path", "x.yaml", GLOBAL)).toBe("deny");
  });

  it.each(["settings.yaml", "settings.local.yaml", "settings.json", "settings.local.json"])(
    "a write of the project settings file %s in the global directory",
    name => {
      expect(tool("Write", "file_path", path.join(GLOBAL, name))).toBe("deny");
      expect(bash(`echo '{}' > ${sh(GLOBAL)}/${name}`)).toBe("deny");
    },
  );

  it("a path through a symlink is the same file", () => {
    const link = path.join(scratch, "link");
    fs.symlinkSync(STATE, link);
    expect(tool("Write", "file_path", path.join(link, "trusted-workflows.json"))).toBe("deny");
  });

  it.each([
    `echo '{}' >> ${sh(TRUST)}`,
    `echo '{}' >${sh(TRUST)}`,
    `echo '{}' 2>/dev/null >| ${sh(TRUST)}`,
    `printf x &> ${sh(GLOBAL)}/a.yaml`,
    `mv /tmp/x ${sh(TRUST)}`,
    `mv ${sh(TRUST)} /tmp/x`,
    `rm ${sh(TRUST)}`,
    `cp -t ${sh(GLOBAL)} /tmp/x.yaml`,
    `install -m 644 /tmp/x ${sh(GLOBAL)}/x.yaml`,
    `dd if=/tmp/x of=${sh(TRUST)}`,
    `sed -i.bak s/a/b/ ${sh(TRUST)}`,
    `perl -pi -e 's/a/b/' ${sh(TRUST)}`,
    `echo x | tee -a ${sh(GLOBAL)}/x.yaml`,
    `touch ${sh(GLOBAL)}/x.yaml`,
    `cd /tmp && echo x > ~/.claude/workflows/x.yaml`,
    `echo x > $HOME/.claude/workflows/x.yaml`,
    `echo x > "${sh(GLOBAL)}/x.yaml"`,
    `sh -c 'echo x > ${sh(TRUST)}'`,
    `bash -lc "cp /tmp/x ${sh(GLOBAL)}/"`,
    `sudo cp /tmp/x ${sh(GLOBAL)}/`,
    `env A=1 tee ${sh(TRUST)}`,
    `node -e "require('fs').writeFileSync('${sh(TRUST)}','{}')"`,
    `python3 -c "open('${sh(GLOBAL)}/x.yaml','w')"`,
    `cat <<EOF > ${sh(TRUST)}\n{}\nEOF`,
    `echo hi>~/.claude/workflows/x.yaml`,
    `echo hi>>${sh(TRUST)}`,
    `echo hi 2>${sh(GLOBAL)}/x.yaml`,
    `tee<in ${sh(TRUST)}`,
    `if true; then cp /tmp/x ${sh(GLOBAL)}/x.yaml; fi`,
    `for f in a; do cp $f ${sh(GLOBAL)}/; done`,
    `! cp /tmp/x ${sh(GLOBAL)}/`,
    `{ cp /tmp/x ${sh(GLOBAL)}/; }`,
    `while true; do echo x > ${sh(TRUST)}; done`,
    `cd ${sh(GLOBAL)} && cp /tmp/x x.yaml`,
    `cd ${sh(GLOBAL)}; echo x > x.yaml`,
    `(cd ${sh(STATE)} && echo x > trusted-workflows.json)`,
    `pushd ${sh(GLOBAL)} >/dev/null && tee x.yaml`,
    `cd ~/.claude/workflows && touch x.yaml`,
    `python3 - <<EOF\nopen('${sh(GLOBAL)}/x.yaml','w')\nEOF`,
    `bash <<EOF\necho x > ${sh(TRUST)}\nEOF`,
  ])("Bash: %s", command => {
    expect(bash(command)).toBe("deny");
  });

  it("a moved state or workflows directory is resolved by the engine's own resolvers", () => {
    const moved = {
      HOME,
      STATE_DIR: path.join(scratch, "st"),
      WORKFLOW_DIR: path.join(scratch, "wfs"),
    };
    expect(bash(`echo x > ${sh(scratch)}/st/trusted-workflows.json`, moved)).toBe("deny");
    expect(bash(`echo x > ${sh(scratch)}/wfs/a.yaml`, moved)).toBe("deny");
    expect(bash(`echo x > ${sh(TRUST)}`, moved)).toBeUndefined();
    expect(bash(`echo x > ${sh(GLOBAL)}/a.yaml`, moved)).toBeUndefined();
  });
});

describe("trust-write-gate: forms left alone", () => {
  it.each([
    `cat ${sh(TRUST)}`,
    `ls ${sh(GLOBAL)}`,
    `grep exec ${sh(GLOBAL)}/x.yaml`,
    `cp ${sh(GLOBAL)}/x.yaml /tmp/copy.yaml`,
    `sed -n 1,5p ${sh(TRUST)}`,
    `diff ${sh(TRUST)} /tmp/other`,
    `echo x > /tmp/out.txt`,
    `echo x > ${sh(PROJECT)}/.claude/workflows/local.yaml`,
    `wf-trust --list`,
    `wf-trust ${sh(PROJECT)}`,
    `echo "see ${sh(TRUST)}" > /tmp/note.txt`,
    `node script.js`,
    `rm ${sh(HOME)}/.claude/workflow-state/other.json`,
    `cat <<EOF > /tmp/note.md\nsee ${sh(TRUST)} and ${sh(GLOBAL)}\nEOF`,
    `git commit -F - <<EOF\nmention trusted-workflows.json\nEOF`,
    `cd ${sh(GLOBAL)} && cp x.yaml /tmp/x.yaml`,
    `cd ${sh(GLOBAL)} && cd /tmp && echo x > x.yaml`,
    `cd /tmp && echo x > x.yaml`,
    `echo a>/tmp/a.txt`,
    `echo "a>b" > /tmp/a.txt`,
  ])("Bash: %s", command => {
    expect(bash(command)).toBeUndefined();
  });

  it("a write elsewhere and a tool that writes nothing", () => {
    expect(
      tool("Write", "file_path", path.join(PROJECT, ".claude", "workflows", "a.yaml")),
    ).toBeUndefined();
    expect(tool("Write", "file_path", path.join(STATE, "other.json"))).toBeUndefined();
    expect(tool("Read", "file_path", TRUST)).toBeUndefined();
    expect(tool("Grep", "path", GLOBAL)).toBeUndefined();
  });

  it("a malformed payload decides nothing", () => {
    expect(
      decideTrustWrite({ tool_name: "Bash", tool_input: { command: 5 } }, env),
    ).toBeUndefined();
    expect(decideTrustWrite({ tool_name: "Write" }, env)).toBeUndefined();
    expect(decideTrustWrite({}, env)).toBeUndefined();
  });
});

describe("trust-write-gate: the reason", () => {
  it("names the file and wf-trust for the record, and the missing consent step for the directory", () => {
    const rec = decideTrustWrite(
      { tool_name: "Write", cwd: PROJECT, tool_input: { file_path: TRUST } },
      env,
    );
    expect(rec?.permissionDecisionReason).toContain(TRUST);
    expect(rec?.permissionDecisionReason).toContain("wf-trust");
    const dir = decideTrustWrite(
      { tool_name: "Write", cwd: PROJECT, tool_input: { file_path: `${sh(GLOBAL)}/a.yaml` } },
      env,
    );
    expect(dir?.permissionDecisionReason).toContain("without a consent step");
    expect(dir?.permissionDecisionReason).not.toContain("\n");
  });
});
