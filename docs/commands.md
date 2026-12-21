# Commands

Run `weka <command> --help` for a command's arguments and options.
`--help` (or `-h`) also works at the top level, where it lists every command.

`<branch or name>` is a branch or worktree name.
It defaults to the current worktree, except for `weka new`.

| Command                                     | What it does                                                                       |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| `weka init`                                 | Create `weka.json` and the schema copy in this repository                          |
| `weka new [<branch or name>]`               | Create a worktree and dev container from the default branch (not implemented yet)  |
| `weka up [<branch or name>]`                | Start the dev container (not implemented yet)                                      |
| `weka down [<branch or name>]`              | Stop the dev container (not implemented yet)                                       |
| `weka shell [<branch or name>]`             | Open a shell in the dev container (not implemented yet)                            |
| `weka exec [<branch or name>] -- <command>` | Run a command in the dev container (not implemented yet)                           |
| `weka rebuild [<branch or name>]`           | Rebuild the dev container (not implemented yet)                                    |
| `weka code [<branch or name>]`              | Open the worktree in VS Code (not implemented yet)                                 |
| `weka rm [<branch or name>]`                | Remove a worktree and its container (alias `remove`; not implemented yet)          |
| `weka prune`                                | Prune merged or deleted worktrees (not implemented yet)                            |
| `weka ls`                                   | List worktrees, containers and forwarded ports (alias `list`; not implemented yet) |
| `weka about [--laser]`                      | Print the weka logo and version                                                    |
| `weka setup [<url> [<dir>]]`                | Clone or adopt the primary clone and create its worktrees folder                   |

Commands that aren't implemented yet print a message with a link to the issue that tracks them, and exit with a non-zero code.

## about

`weka about` prints the weka logo and the version.
The logo is coloured on a terminal, unless `NO_COLOR` is set.
`weka about --laser` gives the weka laser eyes, firing at the ground.
The image versions are [assets/logo-no-laser.svg](../assets/logo-no-laser.svg) and [assets/logo.svg](../assets/logo.svg), each with a PNG beside it.

## setup

`weka setup` prepares a repository for worktrees.

- `weka setup <url> [<dir>]` clones the repository into `./<repo-name>` (or `<dir>`), as `git clone` does.
  The URL is an argument because `weka.json` is inside the repository, so weka can't read it before cloning.
- `weka setup` with no arguments adopts the primary clone containing the current folder.
  From a linked worktree, it adopts that worktree's primary clone and says which one.
  Nothing is moved or re-cloned.

Either way it creates the worktrees folder beside the clone: `<repo-name>.worktrees/`, or `worktreesFolder` from `weka.json`.

```text
polymath/            the primary clone
polymath.worktrees/  the worktrees folder
```

Running it again is safe.
On a repository that is already set up it prints `already set up` and changes nothing.

It exits with an error when:

- Any prerequisite is missing: `git`, `docker`, Node.js 22.18.0 or later, or the dev container CLI (`npm install --global @devcontainers/cli`).
- There is no URL and the current folder isn't in a git repository.
- It is run from a linked worktree and its primary clone can't be found.
- The clone target exists and isn't a git clone.
- The clone target is a clone of a different repository, or has no `origin` remote. It is left untouched; run `weka setup` inside it to adopt it.
- The running weka is older than `minimumVersion` in the cloned `weka.json`.
  The clone is kept.
