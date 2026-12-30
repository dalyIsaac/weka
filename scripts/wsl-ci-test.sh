#!/bin/bash
# Runs the WSL tests in CI's distro, as the user weka. It takes the folder of
# Windows' VS Code, and runs in the checkout on the Windows drive.
set -eux

export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
systemctl --user start podman.socket
docker info
# Without both, the test couldn't catch a missing `user: root` (#171).
test "$(docker info --format '{{.Host.Security.Rootless}}')" = true
docker --version | grep -E 'version (6\.([2-9]|[1-9][0-9])|[7-9])\.'

# Without the prompt to install the WSL extension, which nobody can answer.
export DONT_PROMPT_WSL_INSTALL=1
PATH="$PATH:$(wslpath -u "$1")/bin"
export PATH
code --version

# Podman and npm are much slower on the Windows drive, and so is VS Code.
git config --global --add safe.directory '*'
git clone --quiet . ~/checkout
cd ~/checkout
npm ci
# Temporary: without the fix for #171, to see the test fail.
sed -i '/^    user: root$/d' .devcontainer/compose.yml
test "$(grep -c "user: root" .devcontainer/compose.yml)" = 0
# The test copies the files as they are now.
WEKA_WSL_TESTS=1 npm run test:wsl
