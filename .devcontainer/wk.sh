#!/bin/sh
# Runs weka's own CLI from this worktree. "cli" in weka.json would do this, but
# the released weka that contributors have rejects a key that it doesn't know.
exec node /workspaces/weka/scripts/wk.mts "$@"
