import { isMap, isScalar, isSeq, Pair, parseDocument, Scalar, visit, YAMLMap, } from "yaml";
import { z } from "zod";
import { CodexChainSchema, DIFFICULTY_MAX, DIFFICULTY_MIN } from "./types.js";
function scalar(text, json) {
    const node = new Scalar(text);
    if (json)
        node.type = Scalar.QUOTE_DOUBLE;
    return node;
}
function comments(...nodes) {
    const lines = [];
    for (const node of nodes) {
        if (!isScalar(node) && !isMap(node) && !isSeq(node))
            continue;
        visit(node, {
            Node(_key, child) {
                if (child.commentBefore)
                    lines.push(child.commentBefore);
                if (child.comment)
                    lines.push(child.comment);
            },
        });
    }
    return lines.length ? lines.join("\n") : undefined;
}
function compactChoice(choice, json) {
    if (!isMap(choice))
        return choice;
    const fallback = choice.get("fallback", true);
    if (isMap(fallback))
        choice.set("fallback", compactChoice(fallback, json));
    const model = choice.get("model");
    const effort = choice.get("effort");
    if (choice.items.length !== 2 || typeof model !== "string" || typeof effort !== "string")
        return choice;
    const value = scalar(`${model} ${effort}`, json);
    const childComments = comments(...choice.items.flatMap(pair => [pair.key, pair.value]));
    value.commentBefore =
        [choice.commentBefore, childComments].filter(Boolean).join("\n") || undefined;
    value.comment = choice.comment;
    value.anchor = choice.anchor;
    return value;
}
function legacyRangeEnd(upto, from) {
    if (typeof upto !== "number" || !Number.isInteger(upto) || upto < from || upto > DIFFICULTY_MAX)
        throw new Error(`invalid or out-of-order upto: ${String(upto)}`);
    return upto;
}
function convertStage(value, doc, json) {
    if (!isSeq(value))
        return undefined;
    const ranges = new YAMLMap(doc.schema);
    ranges.flow = json;
    ranges.commentBefore = value.commentBefore;
    ranges.comment = value.comment;
    ranges.anchor = value.anchor;
    let from = DIFFICULTY_MIN;
    for (const row of value.items) {
        if (!isMap(row))
            throw new Error("old model table row must be an object");
        const upto = legacyRangeEnd(row.get("upto"), from);
        const removed = row.items.find(pair => isScalar(pair.key) && pair.key.value === "upto");
        const key = scalar(`${from}-${upto}`, json);
        key.commentBefore =
            [row.commentBefore, comments(removed?.key, removed?.value)].filter(Boolean).join("\n") ||
                undefined;
        key.spaceBefore = row.spaceBefore;
        row.commentBefore = undefined;
        row.delete("upto");
        ranges.items.push(new Pair(key, compactChoice(row, json)));
        from = upto + 1;
    }
    if (from !== DIFFICULTY_MAX + 1)
        throw new Error("old model table must end at upto 10");
    return ranges;
}
function convertStages(stages, doc, json) {
    if (!isMap(stages))
        return false;
    let changed = false;
    for (const pair of stages.items) {
        const ranges = convertStage(pair.value, doc, json);
        if (!ranges)
            continue;
        pair.value = ranges;
        changed = true;
    }
    return changed;
}
function convertWorkflow(table, doc, json) {
    const old = table.items.find(pair => isScalar(pair.key) && pair.key.value === "rows");
    const stages = table.get("stages", true);
    let changed = convertStages(stages, doc, json);
    if (old) {
        const ranges = convertStage(old.value, doc, json);
        if (!ranges)
            throw new Error("old model_table.rows must be a sequence");
        if (isMap(stages)) {
            if (stages.has("execute"))
                throw new Error("both model_table.rows and stages.execute are set");
            const execute = scalar("execute", json);
            execute.commentBefore = comments(old.key);
            stages.items.push(new Pair(execute, ranges));
            table.delete("rows");
        }
        else {
            if (stages !== undefined)
                throw new Error("model_table.stages must be a map");
            const map = new YAMLMap(doc.schema);
            map.flow = json;
            map.items.push(new Pair(scalar("execute", json), ranges));
            if (isScalar(old.key))
                old.key.value = "stages";
            old.value = map;
        }
        changed = true;
    }
    const review = table.get("review", true);
    if (isMap(review)) {
        for (const pair of review.items) {
            // Existing object choices remain valid unless they use an old object fallback.
            if (!isMap(pair.value) || !isMap(pair.value.get("fallback", true)))
                continue;
            compactChoice(pair.value, json);
            changed = true;
        }
    }
    return changed;
}
function offset(text, index) {
    return index - text.lastIndexOf("\n", index - 1) - 1;
}
function modelTablePair(doc) {
    return isMap(doc.contents)
        ? doc.contents.items.find(pair => isScalar(pair.key) && pair.key.value === "model_table")
        : undefined;
}
/** Convert the table's source span, keeping other bytes and YAML comments. */
export function convertModelTable(text, json) {
    if (json)
        JSON.parse(text);
    const doc = parseDocument(text, { prettyErrors: false });
    if (doc.errors.length > 0)
        throw doc.errors[0];
    const pair = modelTablePair(doc);
    const table = pair?.value;
    const key = pair?.key;
    if (!isMap(table) || !table.range || !isScalar(key) || !key.range)
        return { text, changed: false };
    const [valueStart, end] = table.range;
    const start = key.range[1];
    let changed = false;
    if (json && !doc.has("name")) {
        for (const pair of table.items)
            if (convertStages(pair.value, doc, json))
                changed = true;
    }
    else {
        changed = convertWorkflow(table, doc, json);
    }
    if (!changed)
        return { text, changed };
    const rendered = doc.toString({ lineWidth: 0 });
    const next = modelTablePair(parseDocument(rendered));
    const nextTable = next?.value;
    const nextKey = next?.key;
    if (!isMap(nextTable) || !nextTable.range || !isScalar(nextKey) || !nextKey.range)
        throw new Error("converted model_table could not be rendered");
    const [newValueStart, newEnd] = nextTable.range;
    let body = rendered.slice(nextKey.range[1], newEnd);
    if (!table.flow) {
        const delta = offset(text, valueStart) - offset(rendered, newValueStart);
        body = body.replace(/\n +/g, spaces => "\n" + " ".repeat(Math.max(0, spaces.length - 1 + delta)));
        if (!text.slice(start, end).endsWith("\n"))
            body = body.replace(/\n$/, "");
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const converted = text.slice(0, start) + body.replaceAll("\n", eol) + text.slice(end);
    if (json)
        JSON.parse(converted);
    const checked = parseDocument(converted, { prettyErrors: false });
    if (checked.errors.length > 0)
        throw checked.errors[0];
    return { text: converted, changed };
}
const LegacyBandSchema = z.strictObject({ upto: z.number(), chain: CodexChainSchema });
function convertBands(value, doc) {
    if (!isSeq(value))
        return undefined;
    const ranges = new YAMLMap(doc.schema);
    let from = DIFFICULTY_MIN;
    for (const raw of value.toJSON()) {
        const { upto: end, chain } = LegacyBandSchema.parse(raw);
        const upto = legacyRangeEnd(end, from);
        const { model, effort, service_tier } = chain[0];
        const uniform = effort !== undefined &&
            chain.every(entry => entry.model === model && entry.effort === effort && entry.service_tier === service_tier);
        const accounts = chain.map(entry => entry.account);
        const choice = uniform
            ? {
                model,
                effort,
                account: accounts.length === 1 ? accounts[0] : accounts,
                ...(service_tier !== undefined ? { service_tier } : {}),
            }
            : chain;
        ranges.items.push(new Pair(`${from}-${upto}`, doc.createNode(choice)));
        from = upto + 1;
    }
    if (from !== DIFFICULTY_MAX + 1)
        throw new Error("old Codex bands must end at upto 10");
    return ranges;
}
/** Convert settings JSON to block YAML. A named workflow uses the in-place converter. */
export function convertProjectSettings(text) {
    JSON.parse(text);
    const doc = parseDocument(text, { prettyErrors: false });
    if (doc.errors.length > 0)
        throw doc.errors[0];
    if (!isMap(doc.contents))
        throw new Error("expected a project settings object");
    if (doc.has("name"))
        return undefined;
    const table = doc.get("model_table", true);
    if (isMap(table))
        for (const pair of table.items)
            convertStages(pair.value, doc, false);
    const codex = doc.get("codex", true);
    if (isMap(codex)) {
        const defaults = convertBands(codex.get("default_bands", true), doc);
        if (defaults)
            codex.set("default_bands", defaults);
        const stages = codex.get("stage_bands", true);
        if (isMap(stages))
            for (const pair of stages.items)
                pair.value = convertBands(pair.value, doc) ?? pair.value;
    }
    visit(doc, {
        Collection(_key, node) {
            node.flow = false;
        },
        Scalar(_key, node) {
            node.type = undefined;
        },
    });
    return doc.toString({ lineWidth: 0 });
}
