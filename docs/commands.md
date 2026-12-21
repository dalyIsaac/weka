# Commands

Run `weka <command> --help` for a command's arguments and options.
`--help` (or `-h`) also works at the top level, where it lists every command.

`<branch or name>` is a branch or worktree name.
`weka new` and `weka rm` need it.
`weka up`, `weka down`, `weka shell`, `weka exec`, `weka rebuild` and `weka code` default to the current worktree when it is left out.

```text
weka
├── Set up a repository
│   ├── init                                Create weka.json and the schema copy in this repository
│   └── setup [<url> [<dir>]]               Clone or adopt the primary clone and create its worktrees folder
│
│
├── Manage worktrees
│   ├── new <branch or name>                Create a worktree from a branch, or from the default branch (container: #5)
│   ├── ls                                  List worktrees (alias list; containers and forwarded ports: #5)
│   ├── rm <branch or name>                 Remove a worktree (alias remove; container: #5)
│   │   ├── --force                         Remove it even with unmerged, unpushed or uncommitted changes
│   │   ├── --yes                           Don't ask for confirmation
│   │   └── --delete-branch                 Also delete the branch
│   │
│   └── prune                               Remove worktrees whose branches are merged or gone upstream
│       ├── --all                           Also consider worktrees that aren't merged or gone upstream (never the default branch's worktree)
│       ├── --at-default                    Also remove worktrees whose branch is at the default branch's tip
│       ├── --dry-run                       List what would be removed and change nothing
│       ├── --yes                           Don't ask for confirmation
│       └── --force                         Remove worktrees that would be skipped as unsafe
│
│
├── Use the dev container (not implemented yet)
│   ├── up [<branch or name>]               Start the dev container
│   ├── down [<branch or name>]             Stop the dev container
│   ├── shell [<branch or name>]            Open a shell in the dev container
│   ├── exec [<branch or name>] -- <cmd>    Run a command in the dev container
│   ├── rebuild [<branch or name>]          Rebuild the dev container
│   └── code [<branch or name>]             Open the worktree in VS Code
│
│
└── about [--laser]                         Print the weka logo and version
```

Commands that aren't implemented yet print a message with a link to the issue that tracks them, and exit with a non-zero code.

## new

`weka new <branch or name>` creates a worktree for the branch.
The argument is required.

- An existing local branch is checked out.
- An existing branch on `origin` is tracked.
- Otherwise a new branch is created from the default branch, preferring `origin`'s copy of it.

The default branch is `defaultBranch` in `weka.json` when it is set.
Otherwise it is `origin/HEAD` when it is set.
Otherwise it is `init.defaultBranch`, when that branch exists, or else `main` or `master`, or else the current branch.

The worktree goes in the worktrees folder (`worktreesFolder` in `weka.json`, or `<repo-name>.worktrees/` beside the clone).
Its folder is the name with `/` and other unsafe characters replaced by `-`, so `feature/x` becomes `feature-x`.
If another worktree already has that folder name, a six-character hash of the name is added, as in `feature-x-3f9a1c`.

`weka new` prints the path, how the branch was found, and `Dev container: not created yet (tracked in #5)`.
Dev containers arrive with [#5](https://github.com/dalyIsaac/weka/issues/5).

## ls

`weka ls` lists one row per worktree, including the primary clone, so the rows match `git worktree list`.
The columns are NAME, BRANCH, PATH and CONTAINER.
The primary clone is shown as `(primary)`, and a detached worktree's branch as `(detached)`.
A `*` marks the worktree that contains the current folder.
CONTAINER is `none` until [#5](https://github.com/dalyIsaac/weka/issues/5) adds dev containers.

## rm

`weka rm <branch or name>` removes a worktree.
The argument is required, so `weka rm` with no argument fails with `weka rm needs a branch or name`.
It doesn't default to the current worktree.
The argument is a branch name or a folder name (slug).

weka refuses to remove:

- the primary clone;
- a worktree that the current folder is inside, so run `weka rm` after you `cd` out of it;
- a worktree with uncommitted changes, unpushed commits or unmerged commits.

Pass `--force` to remove a worktree in the last case.
`--force` doesn't skip the confirmation.

Before it removes anything, `weka rm` asks for confirmation.
Pass `--yes` to skip the question.
Answering anything but `y` or `yes` aborts.

The branch is kept unless you pass `--delete-branch`.
If the worktree is removed but its branch can't be deleted, `weka rm` says so and exits with a non-zero code.

## prune

`weka prune` removes worktrees whose branches are merged into the default branch, or whose upstream was deleted.
A branch is merged when its tip is strictly behind the default branch.
A branch whose tip is the same commit as the default branch isn't merged, so prune leaves it alone.
That covers a new branch with no commits, and a branch that was pushed and fast-forwarded into the default branch.
Use `--at-default` to remove those too.
Before it looks, it fetches from `origin` and prunes stale remote branches.
If the fetch fails, it warns and continues with the state it has.

Each worktree it removes also has its branch deleted.

- `--at-default` also removes worktrees whose branch tip is the same commit as the default branch's tip.
- `--all` also considers worktrees that aren't merged or gone upstream (never the default branch's worktree), such as an unmerged branch with nothing unpushed.
- `--dry-run` lists what would be removed and what would be skipped, and changes nothing.
- `--yes` skips the one confirmation for the whole batch.
- `--force` removes worktrees that have uncommitted, unpushed or unmerged work.

Without `--force`, a worktree with any of that work is listed as skipped, with its reasons.
The worktree the current folder is in is always skipped.
When nothing is left to remove, prune prints `Nothing to prune`.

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

- Any prerequisite is missing: `git`, Docker or a Docker-compatible CLI (such as Podman, which provides a `docker` command), Node.js 22.18.0 or later, or the dev container CLI (`npm install --global @devcontainers/cli`).
- There is no URL and the current folder isn't in a git repository.
- It is run from a linked worktree and its primary clone can't be found.
- The clone target exists and isn't a git clone.
- The clone target is a clone of a different repository, or has no `origin` remote. It is left untouched; run `weka setup` inside it to adopt it.
- The running weka is older than `minimumVersion` in the cloned `weka.json`.
  The clone is kept.
