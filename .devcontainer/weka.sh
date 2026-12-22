#!/bin/sh
# Runs weka from this worktree's source. `npm link` can't, because files mounted
# from Windows don't take the permissions it sets.
exec node /workspaces/weka/src/cli.mts "$@"
