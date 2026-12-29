#!/usr/bin/env node
// The shell entry discovers capable tools. Each sees the same payload and answers independently.
import fs from "node:fs";
import { spawnProgram } from "../hooks/hook-lib.mjs";
function isObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseAnswer(json) {
    const answer = JSON.parse(json);
    if (!isObject(answer))
        throw new Error("expected a hook answer object");
    const output = answer.hookSpecificOutput;
    if (output !== undefined) {
        if (!isObject(output))
            throw new Error("expected a hookSpecificOutput object");
        if (Object.hasOwn(output, "updatedInput"))
            throw new Error("updatedInput is not supported");
    }
    return answer;
}
const priority = { allow: 1, ask: 2, deny: 3 };
function join(lines) {
    return lines.filter(Boolean).join("\n") || undefined;
}
// Claude reads one JSON answer per hook. Keep every note and the strongest permission decision.
function mergeAnswers(first, next) {
    const left = first.hookSpecificOutput;
    const right = next.hookSpecificOutput;
    if (!left || !right)
        return { ...first, ...next };
    const a = left.permissionDecision;
    const b = right.permissionDecision;
    const decision = (b ? priority[b] : 0) > (a ? priority[a] : 0) ? b : a;
    return {
        ...first,
        ...next,
        hookSpecificOutput: {
            ...left,
            ...right,
            permissionDecision: decision,
            permissionDecisionReason: join([
                a === decision ? left.permissionDecisionReason : undefined,
                b === decision ? right.permissionDecisionReason : undefined,
            ]),
            additionalContext: join([left.additionalContext, right.additionalContext]),
        },
    };
}
const payload = fs.readFileSync(0, "utf8");
let answer;
for (const tool of process.argv.slice(2)) {
    try {
        // launched as the probe was: npm's `.cmd` shim needs a shell
        const result = spawnProgram(tool, ["gate-hook"], {
            input: payload,
            encoding: "utf8",
            timeout: 4000,
        });
        if (result.error)
            throw result.error;
        const stdout = result.stdout.trim();
        if (result.status !== 0 || !stdout) {
            const report = result.stderr.trim().split("\n", 1)[0];
            if (report || result.status !== 0)
                throw new Error(report || `exited with ${result.signal ?? result.status}`);
            continue;
        }
        const next = parseAnswer(stdout);
        answer = answer ? mergeAnswers(answer, next) : next;
    }
    catch (err) {
        const reason = err.message.replace(/\s+/g, " ");
        process.stderr.write(`tool-gate: ${tool} gate-hook failed (${reason}) — call passes this gate\n`);
    }
}
if (answer)
    process.stdout.write(JSON.stringify(answer) + "\n");
