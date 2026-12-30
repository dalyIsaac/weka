#!/usr/bin/env bash
# Makes `weka` run this checkout's source, in the current bash or zsh session:
#
#   source scripts/setup-local-weka.sh

_weka_setup_local() {
  local file scripts install
  if [ -n "${ZSH_VERSION:-}" ]; then
    # In eval, because bash can't parse it.
    eval 'file=${(%):-%x}'
  else
    file=${BASH_SOURCE[0]}
  fi
  scripts=$(builtin cd -- "$(dirname -- "$file")" >/dev/null && builtin pwd -P) || return 1

  install=$scripts/install-dependencies.mts
  # Git Bash doesn't convert a path with an apostrophe in it for node.
  if command -v cygpath >/dev/null 2>&1; then install=$(cygpath -m -- "$install"); fi
  node "$install" || return 1
  # A checkout can lose the executable bit, and the shell then skips this file
  # and runs an installed weka.
  [ -x "$scripts/local-bin/weka" ] || chmod +x "$scripts/local-bin/weka" || return 1

  case $PATH in
    "$scripts/local-bin":*) ;;
    *) export PATH="$scripts/local-bin:$PATH" ;;
  esac
  echo "weka now runs from ${scripts%/*} in this shell."
}

# A script that is run, not sourced, can't change the shell it was started from.
if [ -n "${ZSH_VERSION:-}" ]; then
  case ${ZSH_EVAL_CONTEXT:-} in *file*) _weka_sourced=1 ;; *) _weka_sourced= ;; esac
elif [ -n "${BASH_VERSION:-}" ] && [ "${BASH_SOURCE[0]}" != "$0" ]; then
  _weka_sourced=1
else
  _weka_sourced=
fi
if [ -z "$_weka_sourced" ]; then
  echo "Run this in bash or zsh, with: source scripts/setup-local-weka.sh" >&2
  unset _weka_sourced
  unset -f _weka_setup_local
  return 1 2>/dev/null || exit 1
fi
unset _weka_sourced

if _weka_setup_local; then
  unset -f _weka_setup_local
else
  unset -f _weka_setup_local
  return 1
fi
