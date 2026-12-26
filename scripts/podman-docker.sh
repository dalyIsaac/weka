#!/bin/bash
# The `docker` of CI's Podman jobs. It runs Podman, and ends a command that
# hangs, so that only its own test fails and the log says which command it was.
limit=${WEKA_HANG_SECONDS:-240}
log=${WEKA_HANG_LOG:-/tmp/weka-hung-commands.log}

# The process $1 and all that it started, except those that left it, as the
# monitor of a container does.
tree() {
  local child
  echo "$1"
  for child in $(pgrep -P "$1"); do
    [ "$child" = "$BASHPID" ] || tree "$child"
  done
}

watch() {
  local end=$((SECONDS + limit)) pids
  while kill -0 "$1" 2>/dev/null; do
    if ((SECONDS >= end)); then
      {
        echo "docker ${*:2}: still running after $limit seconds"
        ps -e -ww --forest -o pid,ppid,stat,wchan:32,etime,args
      } >>"$log"
      pids=$(tree "$1")
      # Podman prints where each of its goroutines is, to the caller's stderr.
      kill -QUIT $pids 2>/dev/null
      sleep 5
      kill -KILL $pids 2>/dev/null
      return
    fi
    sleep 1
  done
}

# Without the caller's pipes, which it would otherwise hold open.
watch $$ "$@" </dev/null >/dev/null 2>&1 &
exec podman "$@"
