function failureTargets(state) {
    const targets = state.cases
        ? Object.entries(state.cases)
            .filter(([code]) => code !== "0")
            .map(([, target]) => target)
        : [];
    const fallback = state.cases ? state.default : state.on_error;
    if (fallback !== undefined)
        targets.push(fallback);
    if (state.on_timeout !== undefined)
        targets.push(state.on_timeout);
    return targets;
}
function targets(state) {
    const routes = Object.values(state.transitions ?? {});
    if (state.type === "exec" || state.type === "fetch") {
        routes.push(...failureTargets(state));
        const success = state.cases ? (state.cases["0"] ?? state.default) : state.on_success;
        if (success !== undefined)
            routes.push(success);
    }
    if (state.on_exhausted !== undefined)
        routes.push(state.on_exhausted);
    if (state.on_skip !== undefined)
        routes.push(state.on_skip);
    return routes;
}
/** Match both templates and prose that asks an agent to read a context key. */
function reads(value, keys = new Set()) {
    if (typeof value === "string") {
        for (const match of value.matchAll(/\bcontext\.([A-Za-z0-9_]+)/g))
            keys.add(match[1]);
    }
    else if (value !== null && typeof value === "object") {
        for (const child of Object.values(value))
            reads(child, keys);
    }
    return keys;
}
/** A bounded graph walk over a resolved workflow, with one witness per writer/key/reader. */
export function execRouteFindings(workflow) {
    const findings = [];
    const nodes = new Map(Object.entries(workflow.states).map(([name, state]) => [
        name,
        { state, reads: reads(state), targets: targets(state) },
    ]));
    for (const [origin, { state }] of nodes) {
        if (state.type !== "exec" || !state.context_set)
            continue;
        const failed = failureTargets(state);
        for (const key of Object.keys(state.context_set)) {
            const seen = new Set([origin]); // A retry can intentionally read an earlier visit's value.
            const queue = failed.map(via => ({ name: via, via }));
            for (const { name, via } of queue) {
                if (seen.has(name))
                    continue;
                seen.add(name);
                const node = nodes.get(name);
                if (!node)
                    continue;
                if (node.reads.has(key)) {
                    const id = [workflow.name, origin, key, name].map(encodeURIComponent).join("/");
                    findings.push({
                        id,
                        message: `${origin} sets "${key}" only on exit 0, but its failure route via ${via} reads it in ${name} [${id}]`,
                    });
                }
                // Treat another declaration as a new writer, after checking that writer's own reads.
                if (!Object.hasOwn(node.state.context_set ?? {}, key))
                    for (const next of node.targets)
                        queue.push({ name: next, via });
            }
        }
    }
    return findings;
}
