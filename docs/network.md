# Network

A dev container can only connect to the hosts on an allowlist.
This makes it harder for code in the container, such as an install script or a misled coding agent, to send your code or tokens elsewhere.

To allow more hosts, list them under [`network`](weka-json.md#network) in `weka.json` and run `weka up`.
The container isn't recreated.

## Default hosts

- **GitHub:** `github.com`, `api.github.com`, `codeload.github.com`, `uploads.github.com`, `objects.githubusercontent.com`, `raw.githubusercontent.com` and `release-assets.githubusercontent.com`
- **Claude Code:** `api.anthropic.com`, `claude.ai`, `claude.com`, `downloads.claude.ai`, `mcp-proxy.anthropic.com` and `platform.claude.com`
- **npm:** `registry.npmjs.org`
- **VS Code:** `marketplace.visualstudio.com`, `update.code.visualstudio.com`, `vscode.download.prss.microsoft.com`, and `<publisher>.gallerycdn.vsassets.io` for each publisher in `customizations.vscode.extensions`

Other package registries aren't on it, such as the ones for apt and pip.
Building the image isn't limited, so install system packages in a Dockerfile.

`"defaults": false` leaves these hosts out.

## What else works

- Connections from your machine to the container's [ports](weka-json.md#ports), which are [published on `127.0.0.1` only](commands.md#ports).
- For a Compose config, the other services on the container's networks.
- DNS lookups, for any name.

Your own machine is blocked.
To reach a server on it, allow `host.docker.internal`, or `host.containers.internal` with Podman.
On Linux, Docker also needs `"runArgs": ["--add-host=host.docker.internal:host-gateway"]`.

IPv6 is blocked, except for connections from outside.

## What it needs

- `iptables` and `getent` in the image.
  The `mcr.microsoft.com/devcontainers/base:ubuntu` image has both.
- A network of the container's own, so not `--network=host`.

If Weka can't set the rules, `weka up` stops the container and fails.
`"network": false` turns the allowlist off.

## How it works

`weka up` sets iptables rules in the container, before `onCreateCommand`, `postCreateCommand` and the other commands run.
It sets them from outside, so code in the container can't change them, even as root.
It also drops the `NET_RAW` capability, because raw packets get around the rules.

Weka looks up each name when you run `weka up`, and writes the addresses to the container's `/etc/hosts`.
If a host stops working because its address has changed, run `weka up` again.

## What isn't protected

- **Allowed hosts can receive data.**
  Code in the container can push to any GitHub repository that a token of its own gives access to, for example.
- **An allowed address can serve other sites too**, because many sites share a content delivery network.
- **DNS lookups can carry data**, in the names that are looked up.
- **A container that starts without Weka has no rules**, for example with `docker start`, or when VS Code reopens a stopped one.
  The next `weka up`, `weka shell`, `weka exec`, `weka code` or harness sets them.
  Use `weka code` to open VS Code.
- Code in the container can edit the worktree's `weka.json`, including the allowlist.
  Look at its changes before you run `weka up`, `weka shell`, `weka code` or a harness, which can all recreate the container with them.
- A container that is privileged, has the `NET_ADMIN` capability or can use the Docker socket can remove the rules.
  Weka warns about the first two.
- Other services of a Compose config aren't limited, and the container can connect to them.
