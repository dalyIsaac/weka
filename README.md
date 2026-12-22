<img src="assets/social-preview.png" alt="weka dev containers: a weka firing a laser from its eye at the ground" width="640">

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

## Commands

`weka init`, `weka setup`, `weka about`, `weka new`, `weka ls`, `weka rm`, `weka prune`, `weka up` and `weka down` are implemented.
The `shell`, `exec` and `code` commands are placeholders that print a link to the issue that tracks them and exit with a non-zero code.

| Command                    | What it does                                                     |
| -------------------------- | ---------------------------------------------------------------- |
| `init`                     | Create `weka.json` and the schema copy                           |
| `about`                    | Print the logo and version                                       |
| `setup`                    | Clone or adopt the primary clone and create its worktrees folder |
| `new`, `rm`, `prune`, `ls` | Create, remove, prune and list worktrees (containers: #29)       |
| `up`, `down`               | Start and stop a worktree's dev container                        |
| `shell`, `exec`, `code`    | Open a shell, run a command, or open VS Code in a dev container  |

`weka new` and `weka rm` need a branch or worktree name.
`weka up` and `weka down` default to the current worktree.
`weka prune` leaves a branch at the default branch's tip alone, unless you pass `--at-default` or `--all`.

See [docs/commands.md](docs/commands.md) for arguments and aliases, or run `weka --help`.

## Documentation

- [Commands](docs/commands.md): every command, its arguments and aliases.
- [weka.json](docs/weka-json.md): the configuration file, its keys, the JSON Schema, and what to commit and what to gitignore.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE)
