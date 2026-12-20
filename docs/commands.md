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
| `weka setup`                                | Clone or adopt the primary clone (not implemented yet)                             |

Commands that aren't implemented yet print a message with a link to the issue that tracks them, and exit with a non-zero code.
