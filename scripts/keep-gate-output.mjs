#!/usr/bin/env node
// Keep a bounded, failure-first copy; print exactly what the fix worker should receive.
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const [queue, task, log] = process.argv.slice(2);
if (!queue || !task || !log || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(task)) {
  console.error("Cannot retain gate output: missing queue, task, or log, or invalid task id");
  process.exit(1);
}
const cap = 12000;
const output = readFileSync(log, "utf8");
const header = `Gate output (cap ${cap} bytes; failing tests and errors first when truncated):\n`;
let body = output;
if (Buffer.byteLength(header + body) > cap) {
  const failure = /^(?:FAIL\s|[✗×]|⎯+\s*Failed Tests\b|(?:[\w]*Error|Exception):|npm (?:ERR!|error\b)|.+:\d+(?::\d+)?(?:\s|:)|.+\bis \d+ chars \(max \d+\))/i;
  const genericFailure = /(?<![\w/.-])(?:fail(?:ed|ure|ures)?|[\w]*error|exception)(?![\w/-]|\.(?=[\w/.-]))/i;
  const continuation = /^(?:[ \t]+\S|[-+] |(?:Expected|Received):|❯|[ \t]*[> ]?\s*\d+\s*\||⎯)/;
  const lines = output.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const failures = [];
  const genericFailures = [];
  const ordinary = [];
  const maxContinuations = 40;
  let section = [];
  let generic = false;
  let blank = [];
  let continuations = 0;
  const flush = () => {
    if (section.length) (generic ? genericFailures : failures).push(section);
    for (const line of blank) ordinary.push(line);
    section = [];
    blank = [];
    continuations = 0;
  };
  // Carry blank lines only when a diagnostic continuation follows them.
  for (const line of lines) {
    const visible = line.replace(/\x1b\[[0-9;]*m/g, "");
    const trimmed = visible.trimStart();
    if (/^[✓✔]/.test(trimmed)) {
      flush();
      ordinary.push(line);
    } else if (failure.test(trimmed)) {
      flush();
      generic = false;
      section.push(line);
    } else if (genericFailure.test(trimmed)) {
      flush();
      generic = true;
      section.push(line);
    } else if (section.length && continuations < maxContinuations && !visible.trim()) {
      blank.push(line);
    } else if (
      section.length && continuations < maxContinuations && continuation.test(visible)
    ) {
      for (const pending of blank) section.push(pending);
      section.push(line);
      blank = [];
      continuations++;
    } else {
      flush();
      ordinary.push(line);
    }
  }
  flush();
  failures.push(...genericFailures);

  const marker = "\n[output truncated at cap]\n";
  const sectionMarker = "[section truncated]\n";
  const sectionMarkerBytes = Buffer.byteLength(sectionMarker);
  const available = cap - Buffer.byteLength(header + marker);
  const withNewline = (chunk) => (chunk.endsWith("\n") ? chunk : chunk + "\n");
  const minShare = 600;
  const share = Math.max(minShare, Math.floor(available / Math.max(1, failures.length)));

  const omissionMarker = (count) => `[${count} more failure sections omitted]\n`;
  const reserve = failures.length * minShare > available
    ? Buffer.byteLength(omissionMarker(failures.length))
    : 0;
  let remaining = available - reserve;

  const fitSection = (section, budget) => {
    const complete = withNewline(section.join(""));
    if (Buffer.byteLength(complete) <= budget) return complete;

    let prefix = "";
    let space = budget - sectionMarkerBytes;
    for (const line of section) {
      const entry = withNewline(line);
      const bytes = Buffer.byteLength(entry);
      if (bytes > space) {
        if (!prefix) {
          // A clipped header still needs a newline before the section marker.
          const encoded = Buffer.from(entry);
          let end = space - 1;
          while ((encoded[end] & 0xc0) === 0x80) end--;
          prefix = encoded.toString("utf8", 0, end) + "\n";
        }
        break;
      }
      prefix += entry;
      space -= bytes;
    }
    return prefix + sectionMarker;
  };

  // Give every admitted failure its share before spending any surplus.
  const selected = [];
  for (const section of failures) {
    if (share > remaining) break;
    const entry = fitSection(section, share);
    selected.push(entry);
    remaining -= Buffer.byteLength(entry);
  }
  const omittedCount = failures.length - selected.length;
  const omitted = omittedCount ? omissionMarker(omittedCount) : "";
  remaining += reserve - Buffer.byteLength(omitted);

  for (let index = 0; index < selected.length && remaining > 0; index++) {
    const bytes = Buffer.byteLength(selected[index]);
    const entry = fitSection(failures[index], bytes + remaining);
    selected[index] = entry;
    remaining -= Buffer.byteLength(entry) - bytes;
  }
  body = selected.join("") + omitted;
  for (const chunk of ordinary) {
    const entry = withNewline(chunk);
    const length = Buffer.byteLength(entry);
    if (length > remaining) continue;
    body += entry;
    remaining -= length;
  }
  body += marker;
}
const dir = resolve(dirname(queue), "..", "backups", "slice-logs", task);
mkdirSync(dir, { recursive: true });
// A completed temporary file is linked into place atomically; an interrupted writer
// cannot leave a partial gate-N file that causes a retry to skip that ordinal.
const tempDir = mkdtempSync(join(dir, ".gate-output-"));
const temp = join(tempDir, "output");
let path;
try {
  writeFileSync(temp, header + body);
  let ordinal = 1;
  while (true) {
    path = join(dir, `gate-${ordinal}.txt`);
    try {
      linkSync(temp, path);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      ordinal++;
    }
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
process.stdout.write(`Retained gate output: ${path}\n${header}${body}`);
