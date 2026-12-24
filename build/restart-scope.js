import path from "node:path";
import ts from "typescript";
/** Walk runtime imports in a revision; the reader returns undefined for absent files. */
export function serverClosure(read) {
    const seen = new Set();
    function visit(file) {
        if (seen.has(file))
            return;
        const source = read(file);
        if (source === undefined)
            throw new Error(`Cannot read server module ${file}`);
        seen.add(file);
        const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
        function walk(node) {
            let specifier;
            if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly)
                specifier = node.moduleSpecifier;
            if (ts.isExportDeclaration(node) && !node.isTypeOnly)
                specifier = node.moduleSpecifier;
            if (ts.isCallExpression(node) &&
                (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                    (ts.isIdentifier(node.expression) && node.expression.text === "require")))
                specifier = node.arguments[0];
            if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith(".")) {
                const target = path.posix
                    .normalize(path.posix.join(path.posix.dirname(file), specifier.text))
                    .replace(/\.js$/, ".ts");
                if (target.startsWith("src/"))
                    visit(target);
            }
            ts.forEachChild(node, walk);
        }
        walk(ast);
    }
    visit("src/index.ts");
    return seen;
}
/** Decide from changed paths and both revisions' server closures. */
export function restartLine(files, closure, dependenciesChanged) {
    const relevant = files.filter(file => {
        if (/\.test\.[cm]?[jt]sx?$/.test(file) || /(^|\/)fixtures?\//.test(file))
            return false;
        return (closure.has(file) ||
            file.startsWith("agents/") ||
            file === "hooks/hooks.json" ||
            file === ".mcp.json" ||
            file.startsWith(".claude-plugin/") ||
            /^templates\/[^/]+\.ya?ml$/.test(file) ||
            (file === "package.json" && dependenciesChanged));
    });
    if (relevant.length)
        return `RESTART Claude: ${relevant.slice(0, 5).join(", ")}`;
    return "no restart needed (scripts and pane apply on their next load; drivers on spawn; skills on sync)";
}
