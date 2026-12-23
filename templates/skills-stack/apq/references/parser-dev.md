# apq self-development recipes

Part of the apq skill — recipes for developing/debugging apq ITSELF (writer, grammar plugin, parser corpus, .hxtest fixtures, predictors), not for everyday use of apq on project code.

```sh
# Byte-span annotation — debug parser bugs producing same-span duplicates
apq probe --lang haxe 'class C { var x = a ? 1. : 2.; }' --depth 6 --spans

# Writer iteration loop — parse + format-write
apq ast file.hx --writer-output           # TRIVIA pipeline (corpus harness)
apq ast file.hx --writer-output-plain     # PLAIN pipeline (unit-test entry)
apq ast file.hx --writer-probe           # both, === trivia === / === plain === fences (.hxtest: section 1 drives both)
apq probe --lang haxe '<code>' --writer-probe         # both for inline source (forwards to ast --writer-probe)

# Writer-bug AST diff (input ↔ output) — collapses whitespace noise
apq ast file.hx --writer-output --diff

# Structural AST diff between two files
apq diff a.hx b.hx
apq diff a.hx b.hx --flat --limit 3       # for piping / long divergences

# Strip + parse-check (sole-blocker confirmation)
apq strip /tmp/probe.hx --replace 'inner;}' --with '}'
apq strip /tmp/probe.hx --delete '...' --show
apq strip --lang haxe --regex --replace 'new \w+<\w+>\(' --with ''
apq strip <files...> --replace … --with …  # multi-file batch with summary
apq strip --lang haxe --from-cluster '<key>' --delete '...'  # apply across a recon cluster
apq strip <file> --replace A --with A2 --replace B --with B2 --per-pattern  # interlocking-vs-sole diagnostic

# Strip dry-run — typo guard (no parse, ≥1 match required per pattern)
apq strip file.hx --replace <p> --with <r> --dry-run

# .hxtest fixtures: section 2 auto-extracts for parse, section 3 for expected
apq strip /path/to/case.hxtest --replace 'final ?' --with 'final '
apq ast /path/to/case.hxtest --writer-output

# Sweep snapshot (read-only; written as side-effect of `node bin/test.js`)
ANYPARSE_HXFORMAT_FORK=/… node bin/test.js   # writes bin/.last-sweep.json + auto-rotates .prev-sweep.json
apq sweep --lang haxe                                     # totals
apq sweep --lang haxe --diff                              # auto-default: bin/.prev-sweep.json (zero-setup pre/post-slice)
apq sweep --lang haxe --prev /tmp/baseline.json
apq sweep --lang haxe --save /tmp/baseline.json           # explicit baseline (survives next sweep)

# Suite counts: read the tests executed: and results: lines from node bin/test.js,
# or use the aggregate from node bin/dev.js shard.

# Recon — skip-parse drill harness
ANYPARSE_HXFORMAT_FORK=/… apq recon --lang haxe --top 20            # corpus sweep + cluster histogram
apq recon --lang haxe --probe /path/to/case.hxtest                  # single-file PARSE OK/FAIL
apq recon --lang haxe --cluster '<exact-key>'                       # drill into ONE cluster (full path list)
apq recon --lang haxe --cluster '<key>' --source                    # + windowed src around fail-locus

# Upper-bound predictor BEFORE grammar edit
apq recon --lang haxe --predict-strip --replace '<pat>' --with '<repl>'
apq recon --lang haxe --predict-strip --delete '<pat>'
apq recon --lang haxe --predict-strip --regex --replace '<re>' --with '<repl>'  # one regex covers every site
apq recon --lang haxe --predict-strip --source                                  # + windowed src around NEW locus on STILL FAIL
apq recon --lang haxe --probe <file> --predict-strip --replace <p> --with <r>   # single-file form

# Terminator-insertion predictor (inverse of strip)
apq recon --lang haxe --predict-relax                               # corpus sweep
apq recon --lang haxe --predict-relax --no-target-cluster '<expected-msg>'  # drill footer NO TARGET bucket
apq recon --lang haxe --probe <file> --predict-relax                # single-file

# Regression probe — diff current corpus vs prior snapshot, no full rerun
ANYPARSE_HXFORMAT_FORK=/… apq recon --lang haxe --regression-probe

# Construct enumeration via regex (when forward-locus clusters miss)
apq recon --lang haxe --candidates 'new [A-Z]\w*<'

# Permissive-construct field-optionalization predictor
apq recon --lang haxe --permissive-construct

# Byte-equality of writer output (the only route; prints a byte diff on mismatch) — THE reflex BEFORE corpus sweep
apq recon --lang haxe --probe /path/to/case.hxtest --writer-equals
apq recon --lang haxe --probe /tmp/probe.hx --writer-equals --expected /tmp/expected.txt
apq recon --lang haxe --probe /path/to/case.hxtest --writer-equals-plain
# Mutex with --predict-strip / --predict-relax (patched source diverges from expected by construction).

# Which `.hx` files in src/ does the grammar plugin fail to parse?
apq self-status --lang haxe                # walk src/
apq self-status test/          # walk test/
apq self-status --lang haxe --strict       # exit 1 if any file skip-parses (CI guard)

```

**Reflexes:**
- **AFTER parser-additive slice, BEFORE sweep**: `apq recon --lang haxe --probe <file> --writer-equals` to confirm byte-PASS upfront (avoids skip→fail surprise).
- **BEFORE grammar edit on a skip-parse cluster**: `apq recon --lang haxe --predict-strip --regex …` confirms the proposed change is the sole parse-blocker.
- **Pre/post-slice sanity**: `apq sweep --lang haxe --diff` after `node bin/test.js` (auto-rotated prev).

## Changing the call graph (moved from SKILL.md)

**Changing the graph? `lint --rule thread-safety` over a big real tree is the only WHOLE-TREE oracle** — there is no edge dump, and per-target `callers` runs cost ~1.4s each. That check consumes the same graph, so a before/after diff of its findings reflects the whole edge set. Two things to expect when reading that diff: findings gain or lose the `(also reachable from a background thread)` annotation as reachability changes (compare findings by `file:line` + sink, NOT by full message — the message embeds a chain that re-renders), and **ADDING edges can REMOVE findings**, because a node with no resolved callers is ASSUMED main; supply its real caller and a stale "main thread reaches" claim correctly disappears. A disappearing finding is still the direction to verify first — confirm the newly-revealed caller really is background before accepting it.
