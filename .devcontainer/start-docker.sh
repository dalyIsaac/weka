#!/bin/sh
# The container's main process: a Docker engine, separate from the host's.
set -eu

# With cgroup v2, containers can start only when no process is in the root
# cgroup (as in https://github.com/moby/moby/blob/master/hack/dind).
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs || :
  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers \
    > /sys/fs/cgroup/cgroup.subtree_control
fi

# Left behind when the container was stopped.
rm -f /var/run/docker.pid /run/containerd/containerd.pid

exec dockerd
