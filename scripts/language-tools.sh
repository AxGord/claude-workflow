# Shared by the project language menu and the read gate. Each row is extension:tool-on-PATH.
# hooks/tool-gate.mjs reads the assignment below as data: keep it one single-quoted line.
language_tools='hx:hxq'

# A capability probe is cheap, independent of the working directory, and reads no payload.
tool_has_gate() {
    "$1" gate-hook --probe </dev/null >/dev/null 2>&1
}
