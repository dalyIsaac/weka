#!/bin/bash
# Sets up the WSL distro of CI's WSL job, as root: rootless Podman that `docker`
# runs, Docker Compose and Node.js, and a user called weka. It takes the folder
# of the downloaded files.
set -eux

downloads=$1

apt-get update
# build-essential is for the packages that npm compiles, such as node-pty.
apt-get install --yes build-essential dbus-user-session git iptables uidmap xz-utils

tar -xzf "$downloads/podman.tar.gz" -C /usr/local --strip-components=3 \
  --no-same-owner podman-linux-amd64/usr/local
tar -xJf "$downloads/node.tar.xz" -C /usr/local --strip-components=1 --no-same-owner
install -m 755 "$downloads/docker-compose" /usr/local/bin/docker-compose
# As the podman-docker package does. Not scripts/podman-docker.sh, which would
# end the long-running commands that VS Code starts.
printf '#!/bin/sh\nexec /usr/local/bin/podman "$@"\n' >/usr/local/bin/docker
chmod 755 /usr/local/bin/docker

# Weka's dev container maps its own user to this one.
useradd --create-home --shell /bin/bash weka
printf '[boot]\nsystemd=true\n[user]\ndefault=weka\n' >/etc/wsl.conf

config=/home/weka/.config/containers
mkdir -p "$config"
printf '[engine]\ncompat_api_enforce_docker_hub = false\ncompose_providers = ["/usr/local/bin/docker-compose"]\n' \
  >"$config/containers.conf"
printf '{"default":[{"type":"insecureAcceptAnything"}]}\n' >"$config/policy.json"
chown -R weka:weka /home/weka/.config
