import { execFileSync } from "node:child_process";
import { restartLine, serverClosure } from "./restart-scope.js";

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error("usage: restart-scope-cli <from> <to>");
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const read = (revision: string, file: string): string | undefined => {
  try {
    return git("show", `${revision}:${file}`);
  } catch {
    return undefined;
  }
};
const closure = new Set([
  ...serverClosure(file => read(from, file)),
  ...serverClosure(file => read(to, file)),
]);
const files = git("diff", "--name-only", "--no-renames", from, to).split("\n").filter(Boolean);
const dependencies = (revision: string) => {
  const pkg = JSON.parse(read(revision, "package.json") ?? "{}") as {
    dependencies?: Record<string, string>;
  };
  return JSON.stringify(Object.fromEntries(Object.entries(pkg.dependencies ?? {}).sort()));
};
console.log(restartLine(files, closure, dependencies(from) !== dependencies(to)));
