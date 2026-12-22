# Commands

Run `weka <command> --help` for a command's arguments and options.
`--help` (or `-h`) also works at the top level, where it lists every command.

`<branch or name>` is a branch or worktree name.
`weka new` and `weka rm` need it.
`weka up`, `weka down`, `weka shell`, `weka exec` and `weka code` default to the current worktree when it is left out.

```text
weka
├── Set up a repository
│   ├── init                                Create weka.json and the schema copy in this repository
│   └── setup [<url> [<dir>]]               Clone or adopt the primary clone and create its worktrees folder
│
│
├── Manage worktrees
│   ├── new <branch or name>                Create a worktree from a branch, or from the default branch (container: #29)
│   ├── ls                                  List worktrees (alias list; containers and forwarded ports: #29)
│   ├── rm <branch or name>                 Remove a worktree (alias remove; container: #29)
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
├── Use the dev container
│   ├── up [<branch or name>]               Start the worktree's dev container
│   │   ├── --rebuild                       Recreate the container even if nothing changed, and pull a newer base image
│   │   └── --yes                           Don't ask before recreating a running container
│   │
│   ├── down [<branch or name>]             Stop the dev container
│   ├── shell [<branch or name>]            Open a shell in the dev container (not implemented yet: #29)
│   ├── exec [<branch or name>] -- <cmd>    Run a command in the dev container (not implemented yet: #29)
│   └── code [<branch or name>]             Open the worktree in VS Code (not implemented yet: #29)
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

`weka new` prints the path, how the branch was found, and how to start the dev container.
It doesn't start the dev container itself yet ([#29](https://github.com/dalyIsaac/weka/issues/29)), so run `weka up`.

## ls

`weka ls` lists one row per worktree, including the primary clone, so the rows match `git worktree list`.
The columns are NAME, BRANCH, PATH and CONTAINER.
The primary clone is shown as `(primary)`, and a detached worktree's branch as `(detached)`.
A `*` marks the worktree that contains the current folder.
CONTAINER is `none` until [#29](https://github.com/dalyIsaac/weka/issues/29) adds container status.
Forwarded ports aren't listed yet either ([#29](https://github.com/dalyIsaac/weka/issues/29)).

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

`weka rm` releases the worktree's host ports.
It doesn't stop or remove the worktree's dev container yet ([#29](https://github.com/dalyIsaac/weka/issues/29)).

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

Like `weka rm`, prune releases the host ports of the worktrees it removes.
It doesn't stop or remove their containers yet ([#29](https://github.com/dalyIsaac/weka/issues/29)).

## up

`weka up [<branch or name>]` starts the dev container for a worktree.
It defaults to the current worktree.
weka runs dev containers only in worktrees, so `weka up` refuses the primary clone.

`weka up` uses the target worktree's own `weka.json`.
It needs a [`devcontainer` section](weka-json.md#devcontainer).

weka knows a worktree's container and ports by its folder name.
When two worktrees have folders with the same name, ignoring case, `weka up` and `weka down` refuse both.
Rename one with `git worktree move`.
`weka rm` and `weka prune` keep the ports while another worktree has the name.

### initializeCommand

`weka up` runs `initializeCommand` on your machine before it builds anything, because Compose or the build may need files that it creates.
The dev container CLI then runs it again.
The dev container spec allows it to run more than once, so write it so that running it twice is safe.
A string runs in your shell, a list runs without one, and the entries of an object run one after another.
Empty commands are skipped.
`${localWorkspaceFolder}`, `${localWorkspaceFolderBasename}`, `${localEnv:NAME}` and `${localEnv:NAME:default}` are replaced.
If it fails, `weka up` stops there.

### Generated files

`weka up` writes `.devcontainer/devcontainer.json` in the worktree, generated from the `devcontainer` section.
For a Compose config, it also writes `.devcontainer/weka.compose.override.yml`.
It overwrites hand edits to these files.
It also refreshes the [schema copy](weka-json.md#json-schema).

`weka up` refuses to run when either generated file is committed to git.
Move its contents into the `devcontainer` section of `weka.json`, untrack it with `git rm --cached`, and add it to `.gitignore`.

### Image and container

`weka up` always builds the image, using Docker's build cache.
An `image`, and the image of a Compose service without `build`, has nothing to build, and is pulled when it is missing.
If it can't be pulled, `weka up` stops and leaves the old container alone.
It recreates the container only when the image or the generated config changed, and it says why.
Otherwise it starts the existing container, or says that it is already running.
It runs `devcontainer up` either way, to make sure the container is ready.
If that fails after creating or recreating the container, the container may be only partly set up.
The next `weka up` then recreates it, so `postCreateCommand` runs again.
The same happens when setup was interrupted.

Recreating the container loses anything you installed by hand in it.
It also runs `postCreateCommand` again.
The worktree and named volumes are kept.

In a Compose project, weka removes only the dev container.
Compose then recreates the other services whose configuration or image changed, and keeps their volumes, including anonymous ones such as a database's data.
The dev container's own anonymous volumes aren't carried over, so use named volumes for data you want to keep.
When a config stops using Compose, weka stops the old services and doesn't remove them.

If the container, or any other service of its project, is running and it needs recreating, `weka up` asks first.
Pass `--yes` to skip the question.
If you answer no, the container keeps running, and weka warns that it is out of date.

Pass `--rebuild` to recreate the container even if nothing changed.
It first runs `docker pull` for each `image` and for each base image in the `FROM` lines of your Dockerfiles.
It works out variables in `FROM` from the `ARG` defaults before the first `FROM` and from the build args.
A base image that it can't work out or pull gets a warning, and the build uses the local copy.

### Ports

Each port in `ports` gets a host port that stays the same for the worktree.
When the container isn't running and another program is using one of its host ports, weka switches that port to a free one.
It saves the new port, recreates the container and prints a warning with the change.
The other ports stay the same.

A Compose service that declares `ports` is rejected.
Use the top-level `ports` section instead.

### Git

Git works inside the container, on Windows too.
weka mounts the repository's git directory.
It also mounts corrected copies of the worktree's `.git` and `gitdir` files.
The copies are kept in the worktree's folder inside the repository's git directory.
The originals are untouched.
weka sets git's `safe.directory` through environment variables.

Don't run `git worktree prune` inside a container.
It can't see the other worktrees' folders, so it would remove their records from the repository.
weka turns off automatic pruning in the container.

On Windows, git's `core.autocrlf` setting checks files out with CRLF line endings, and git in the container then shows them as modified.
To avoid that, set the line endings in `.gitattributes`, for example `* text=auto eol=lf`.

### Compose

For a Compose config, `workspaceFolder` can't contain `${...}` variables.
weka gives each worktree its own Compose project name.
It sets `COMPOSE_PROJECT_NAME` for this, so a value from your shell or a `.env` file is ignored.

### Errors

`weka up` exits with an error when:

- Docker, or a Docker-compatible CLI that provides `docker`, is missing.
- The dev container CLI is missing (`npm install --global @devcontainers/cli@0.93.0`).
- The Docker engine isn't running.
- A Compose config is used with Buildx 0.37.2 or later and Docker Compose older than 5.7.0.
  The build then fails with `additional privileges requested`, so upgrade Docker Compose.
- The worktree's path or the repository's git directory contains a comma, which Docker's mount syntax can't express.
- No free host port is left for a port that needs one.

## down

`weka down [<branch or name>]` stops the dev container for a worktree.
It defaults to the current worktree.
For a Compose config, it stops all the project's containers, even if the dev container has been removed.

`weka down` doesn't remove the container, and it doesn't release its host ports.
So `weka up` starts the same container again.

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

- Any prerequisite is missing: `git`, Docker or a Docker-compatible CLI (such as Podman, which provides a `docker` command), Node.js 22.18.0 or later, or the dev container CLI (`npm install --global @devcontainers/cli@0.93.0`).
- There is no URL and the current folder isn't in a git repository.
- It is run from a linked worktree and its primary clone can't be found.
- The clone target exists and isn't a git clone.
- The clone target is a clone of a different repository, or has no `origin` remote. It is left untouched; run `weka setup` inside it to adopt it.
- The running weka is older than `minimumVersion` in the cloned `weka.json`.
  The clone is kept.
