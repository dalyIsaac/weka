<img src="assets/social-preview.png" alt="Weka dev containers: a weka firing a laser from its eye at the ground" width="640">

[![CI](https://github.com/dalyIsaac/weka/actions/workflows/ci.yml/badge.svg)](https://github.com/dalyIsaac/weka/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@dalyisaac/weka)](https://www.npmjs.com/package/@dalyisaac/weka)

## Install

Requires Node.js 22.18.0 or later.

```sh
npm install --global @dalyisaac/weka
```

Or run it without installing:

```sh
npx @dalyisaac/weka --help
```

## Quick start

Run this at the root of a git repository:

```sh
weka init
```

This creates `weka.json` and a local copy of its schema, and sets up editors to read `weka.json` as JSON with comments.
Uncomment the `devcontainer` section of `weka.json` to give each worktree a dev container.

## Commands

| Command                    | What it does                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `init`                     | Create `weka.json` and the schema copy                                              |
| `about`                    | Print the logo, version and install location                                        |
| `setup`                    | Clone or adopt the primary clone, create its worktrees folder and set up your shell |
| `new`, `rm`, `prune`, `ls` | Create, remove, prune and list worktrees and their dev containers                   |
| `cd`, `path`               | Change to a worktree's folder, or print it                                          |
| `up`, `down`               | Start and stop a worktree's dev container                                           |
| `shell`, `exec`, `code`    | Open a shell, run a command, or open VS Code in a dev container                     |
| `claude`                   | Run Claude Code, or another [harness](docs/harnesses.md), in a dev container        |
| `env`                      | List the environment variables that a dev container gets                            |
| `completion`               | Print a script that adds tab completion and `weka cd` to your shell                 |

`weka new` and `weka rm` need a branch or worktree name.
`weka up`, `weka down`, `weka shell`, `weka exec`, `weka code`, `weka claude` and `weka env` default to the worktree or primary clone you are in.
`weka cd` and `weka path` default to the primary clone.
In a terminal, Weka [asks for a name](docs/commands.md#prompts) that is missing.
`weka prune` [removes](docs/commands.md#weka-prune) a new worktree that you haven't changed or pushed.
It keeps a pushed branch whose latest commit is also the default branch's latest, unless you pass `--at-default` or `--all`.

See [docs/commands.md](docs/commands.md) for arguments and aliases, or run `weka --help`.
weka has [tab completion](docs/commands.md#weka-completion-shell) for bash, zsh, fish and PowerShell.
The same script makes [`weka cd`](docs/commands.md#weka-cd-branch-or-name) work.

## Documentation

- [Commands](docs/commands.md): every command, its arguments and aliases.
- [Harnesses](docs/harnesses.md): Claude Code and other coding agents, how to sign in, and what the container can see.
- [GitHub and commit signing](docs/github.md): your GitHub login and your signing key in a dev container.
- [Network](docs/network.md): the hosts that a dev container can connect to.
- [weka.json](docs/weka-json.md): the configuration file, its keys, the JSON Schema, and what to commit and what to gitignore.
- [Custom CLIs](docs/custom-clis.md): write your own commands to run in the dev container, with `@dalyisaac/weka/common`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE)
