import fs from "node:fs";
const [file, notice, mode] = process.argv.slice(2);
let log = "";
try { log = fs.readFileSync(file, "utf8"); } catch { /* no reading */ }
const accounts = new Set([...notice.matchAll(/(?:— |, )([^ ,]+) (?:reset not reported|\d{4}-)/g)].map(m => m[1]));
const readings = new Map();
for (const line of log.split("\n")) {
  const head = line.match(/^wf-codex: codex:[^@\s]+@([^\s]+) exit 0(?:;|$)/);
  if (!head || !accounts.has(head[1])) continue;
  const windows = [...line.matchAll(/(?:^|; )(5h|weekly) (\d+(?:\.\d+)?)% resets ([^;\s]+)/g)]
    .map(m => ({ kind: m[1], used: Number(m[2]), reset: Date.parse(m[3]) }))
    .filter(w => Number.isFinite(w.reset));
  if (windows.length) readings.set(head[1], windows);
}
// A window that was not near full does not explain the refusal, so its reset is no time to wait
// for. The line lists 5h before weekly, so the first match of an account prefers 5h.
const candidates = [...readings.values()].map(windows => windows.find(w =>
  w.used >= 80 && w.reset > Date.now() && (mode !== "weekly" || w.kind === "weekly")));
const chosen = candidates.filter(Boolean).sort((a, b) => a.reset - b.reset)[0];
console.log(chosen ? new Date(chosen.reset).toISOString() + " " + chosen.kind : "");
