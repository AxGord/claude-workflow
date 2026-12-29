import fs from "node:fs";
import readline from "node:readline";
import { replyRefusal } from "./dispatcher-reply.js";
const BACKGROUND_START = /^(?:Command running in background with ID: ([\w-]+)(?=[.\s]|$)|Command did not complete within its \d+s timeout and was moved to the background \(ID: ([\w-]+)\))/;
function parseRecord(line) {
    try {
        return JSON.parse(line);
    }
    catch {
        // A transcript can have an incomplete line while Claude Code is still writing it.
        return undefined;
    }
}
function backgroundId(block) {
    const content = block.content;
    const text = typeof content === "string" ? content : content?.[0]?.text;
    const match = typeof text === "string" ? BACKGROUND_START.exec(text) : null;
    return match?.[1] ?? match?.[2];
}
async function ownedShells(transcript, running) {
    const owned = new Set();
    const bashCalls = new Set();
    const input = fs.createReadStream(transcript);
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
        for await (const line of lines) {
            const record = parseRecord(line);
            const blocks = record?.message?.content;
            if (!Array.isArray(blocks))
                continue;
            for (const block of blocks) {
                if (record?.type === "assistant" && block?.type === "tool_use" && block.name === "Bash") {
                    if (typeof block.id === "string")
                        bashCalls.add(block.id);
                }
                if (record?.type !== "user" || block?.type !== "tool_result")
                    continue;
                if (typeof block.tool_use_id !== "string" || !bashCalls.delete(block.tool_use_id))
                    continue;
                // The structured ID is available even when stdout precedes the timeout notice.
                const structuredId = record.toolUseResult?.backgroundTaskId;
                const id = typeof structuredId === "string" && structuredId ? structuredId : backgroundId(block);
                if (id && running.has(id))
                    owned.add(id);
            }
            if (owned.size === running.size)
                break;
        }
    }
    finally {
        lines.close();
        input.destroy();
    }
    return [...owned];
}
async function shellRefusal(payload, transcript) {
    if (!Array.isArray(payload.background_tasks))
        return;
    const running = new Map();
    for (const task of payload.background_tasks) {
        if (task?.type === "shell" && task.status === "running" && typeof task.id === "string")
            running.set(task.id, task);
    }
    if (!running.size)
        return;
    // The payload lists the whole session's tasks. Only a Bash start result in this agent's
    // own transcript is evidence that it owns a shell.
    const owned = await ownedShells(transcript, running);
    if (!owned.length)
        return;
    const tasks = owned.map(id => {
        const command = running.get(id)?.command;
        return typeof command === "string" && command
            ? `${id} (${JSON.stringify(command.slice(0, 200))})`
            : id;
    });
    return (`Your background shell tasks are still running: ${tasks.join(", ")}. ` +
        "Await them in a foreground call or stop them with TaskStop, then hand back.");
}
async function main() {
    const payload = JSON.parse(fs.readFileSync(0, "utf8"));
    if (payload?.hook_event_name !== "SubagentStop" || payload.stop_hook_active === true)
        return;
    const transcript = payload.agent_transcript_path;
    if (typeof transcript !== "string" || !transcript)
        return;
    // One retry passes (`stop_hook_active`), so every refusal is said at once.
    const refusals = [
        await shellRefusal(payload, transcript),
        await replyRefusal(payload.agent_type, payload.last_assistant_message, transcript),
    ].filter(refusal => refusal !== undefined);
    if (!refusals.length)
        return;
    process.stderr.write(`${refusals.join("\n")}\n`);
    process.exitCode = 2;
}
main().catch((err) => {
    process.stderr.write(`subagent-stop-gate: ${err.message} — the stop passes\n`);
});
