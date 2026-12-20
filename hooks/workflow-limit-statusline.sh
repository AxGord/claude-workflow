#!/bin/sh
# Kept for a statusLine command written before the hooks moved to node: runs workflow-limit-statusline.mjs.
exec node "$(dirname "$0")/workflow-limit-statusline.mjs" "$@"
