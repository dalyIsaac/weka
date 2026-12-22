#!/bin/sh
# Sets up a new dev container. Run by postCreateCommand in weka.json.
set -eu

# Docker creates the volume as root.
sudo chown node:node node_modules
npm ci
