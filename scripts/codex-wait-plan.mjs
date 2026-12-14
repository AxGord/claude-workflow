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
const candidates = [...readings.values()].map(windows => mode === "weekly"
  ? windows.find(w => w.kind === "weekly")
  : windows.find(w => w.kind === "5h" && w.used >= 80) ?? [...windows].sort((a, b) => b.used - a.used)[0]);
const chosen = candidates.filter(w => w && w.reset > Date.now()).sort((a, b) => a.reset - b.reset)[0];
console.log(chosen ? new Date(chosen.reset).toISOString() + " " + chosen.kind : "");
