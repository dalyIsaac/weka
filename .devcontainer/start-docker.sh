#!/bin/sh
# The container's main process: a Docker engine, separate from the host's.
set -eu

# TEMPORARY diagnostics for #171.
{
  id
  cat /proc/self/uid_map /proc/self/gid_map /proc/self/cgroup
  ls -ldn /sys/fs/cgroup /sys/fs/cgroup/cgroup.procs /sys/fs/cgroup/cgroup.subtree_control
  cat /sys/fs/cgroup/cgroup.controllers
  grep Cap /proc/self/status
  grep cgroup /proc/self/mountinfo
} 2>&1 || :

if [ -f /sys/fs/cgroup/cgroup.controllers ] && mkdir -p /sys/fs/cgroup/init; then
  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs || :
  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers \
    > /sys/fs/cgroup/cgroup.subtree_control || :
fi

# Left behind when the container was stopped.
rm -f /var/run/docker.pid /run/containerd/containerd.pid

exec dockerd
