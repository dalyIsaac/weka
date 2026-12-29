#!/usr/bin/env fish
# Makes `weka` run this checkout's source, in the current fish session:
#
#   source scripts/setup-local-weka.fish

function _weka_setup_local -a file
    set -l scripts (realpath (dirname $file)); or return 1

    node $scripts/install-dependencies.mts; or return 1
    # A checkout can lose the executable bit, and fish then skips this file and
    # runs an installed weka.
    test -x $scripts/local-bin/weka; or chmod +x $scripts/local-bin/weka; or return 1

    if test "$PATH[1]" != $scripts/local-bin
        set -gx PATH $scripts/local-bin $PATH
    end
    echo "weka now runs from "(dirname $scripts)" in this shell."
end

# A script that is run, not sourced, can't change the shell it was started from.
# The stack trace is empty then.
if not status stack-trace | string length -q
    echo "Run this in fish, with: source scripts/setup-local-weka.fish" >&2
    functions -e _weka_setup_local
    exit 1
end

_weka_setup_local (status filename)
set -l _weka_status $status
functions -e _weka_setup_local
return $_weka_status
