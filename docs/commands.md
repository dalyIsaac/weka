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
│   ├── new <branch or name>                Create a worktree from a branch, or from the default branch, and start its dev container
│   │   └── --from <branch>                 Create the branch from this one, instead of from the default branch
│   │
│   ├── ls                                  List worktrees, with their dev containers and ports (alias list)
│   ├── rm <branch or name>                 Remove a worktree and its dev container (alias remove)
│   │   ├── --force                         Remove it even with unmerged, unpushed or uncommitted changes, or when its container can't be removed
│   │   ├── --yes                           Ask nothing: remove the worktree with its containers, volumes and images, and keep the branch
│   │   ├── --delete-branch                 Also delete the branch
│   │   └── --keep-images                   Keep the images that were built for the worktree
│   │
│   └── prune                               Remove worktrees whose branches are merged or gone upstream, and their dev containers
│       ├── --all                           Also consider worktrees that aren't merged or gone upstream (never the default branch's worktree)
│       ├── --at-default                    Also remove worktrees whose branch is at the default branch's tip
│       ├── --dry-run                       List what would be removed and change nothing
│       ├── --yes                           Ask nothing: remove the worktrees with their containers, volumes, images and branches
│       ├── --force                         Remove worktrees that would be skipped as unsafe, or whose container can't be removed
│       └── --keep-images                   Keep the images that were built for the worktrees
│
│
├── Use the dev container
│   ├── up [<branch or name>]               Start the worktree's dev container
│   │   ├── --rebuild                       Recreate the container even if nothing changed, and pull a newer base image
│   │   └── --yes                           Don't ask before recreating a running container
│   │
│   ├── down [<branch or name>]             Stop the dev container
│   ├── shell [<branch or name>]            Open a shell in the dev container
│   ├── exec [<branch or name>] -- <cmd>    Run a command in the dev container
│   └── code [<branch or name>]             Open the worktree's dev container in VS Code, starting it if needed
│
│
└── about [--laser]                         Print the weka logo and version
```

## new

`weka new <branch or name>` creates a worktree for the branch and starts its dev container.
The argument is required.

- An existing local branch is checked out.
- An existing branch on `origin` is tracked.
- Otherwise a new branch is created from the default branch, preferring `origin`'s copy of it.

Pass `--from <branch>` to create the new branch from another branch, for example to build on work that isn't merged yet:

```sh
weka new my-fix --from big-feature
```

It uses your local branch if there is one, or else `origin`'s.
`--from origin/big-feature` always uses `origin`'s.
If the new branch already exists, `weka new --from` fails and changes nothing.

The default branch is `defaultBranch` in `weka.json` when it is set.
Otherwise it is `origin/HEAD` when it is set.
Otherwise it is `init.defaultBranch`, when that branch exists, or else `main` or `master`, or else the current branch.

The worktree goes in the worktrees folder (`worktreesFolder` in `weka.json`, or `<repo-name>.worktrees/` beside the clone).
Its folder is the name with `/` and other unsafe characters replaced by `-`, so `feature/x` becomes `feature-x`.
If another worktree already has that folder name, a six-character hash of the name is added, as in `feature-x-3f9a1c`.

`weka new` prints the path and how the branch was found.
It then does what [`weka up`](#up) does for the new worktree, and lists the commands you can run next.
If that fails, `weka new` prints the error and exits with a non-zero code, but keeps the worktree.
Fix the problem, then run `weka up`.
That includes a `weka.json` with no `devcontainer` section.

## ls

`weka ls` lists one row per worktree, including the primary clone, so the rows match `git worktree list`.
The columns are NAME, BRANCH, PATH, CONTAINER and PORTS.
The primary clone is shown as `(primary)`, and a detached worktree's branch as `(detached)`.
A `*` marks the worktree that contains the current folder.

CONTAINER is the state of the worktree's dev container:

- `running` or `stopped`.
- `none` when it has no container. The primary clone never has one.
- `unknown` when weka can't tell, because Docker can't be read or another worktree uses the same name.

If Docker can't be read, `weka ls` still lists the worktrees, warns with the reason, and exits with code 0.

PORTS lists the host ports reserved for the worktree, as `web: 20001 -> 3000`: the name, the host port and the container port.
They are listed even when the container isn't running, because they stay reserved.
The container port comes from the worktree's own `weka.json`, and is `?` when that file doesn't give it.

## rm

`weka rm <branch or name>` removes a worktree.
The argument is required, so `weka rm` with no argument fails with `weka rm needs a branch or name`.
It doesn't default to the current worktree.
The argument is a branch name or a folder name (slug).

weka refuses to remove:

- the primary clone;
- a worktree that the current folder is inside, so run `weka rm` after you `cd` out of it;
- a locked worktree, until you run `git worktree unlock`;
- a worktree whose `.git` file is missing or broken, until you run `git worktree repair`;
- a worktree with initialised submodules;
- a worktree with uncommitted changes, unpushed commits or unmerged commits;
- a worktree whose dev container can't be checked or removed, for example because Docker isn't running.

Pass `--force` to remove a worktree in the last three cases.
`--force` doesn't skip the confirmation.

Before it removes anything, `weka rm` lists what it will remove and asks for confirmation.

In a terminal, it asks up to three questions after the list, each of which starts with `Remove`:

1. Whether to remove the worktree, with its containers, networks and volumes. Enter aborts, and nothing else is asked.
2. Whether to remove the branch. Enter keeps it.
3. Whether to remove the images that were built for the worktree. Enter removes them.

Nothing is removed until you have answered them all, so you can still press `Ctrl+C`.
`--delete-branch` and `--keep-images` skip their own question.
Without a terminal on both stdin and stderr, only the first question is asked, and its answer is read from stdin.
It then names everything that goes.

`--yes` asks nothing, and does what `y` does for the first question and Enter for the others:

- it removes the worktree, its containers and its networks;
- it **deletes the volumes of its Compose project, with the data in them**;
- it removes the images that were built for it, unless you pass `--keep-images`;
- it keeps the branch, unless you pass `--delete-branch`.

`--yes` doesn't turn off any check.
weka still refuses to remove a worktree with uncommitted, unpushed or unmerged work, unless you also pass `--force`.
Use `--yes` in scripts, where nobody can answer.

The branch is kept unless you pass `--delete-branch` or choose to remove it.
If the worktree is removed but its branch can't be deleted, `weka rm` says so and exits with a non-zero code.

### Containers and volumes

`weka rm` stops and removes the worktree's dev container before it removes the worktree, and then releases its host ports.
For a Compose config, it removes everything that belongs to the worktree's Compose project:

- all its containers;
- its networks;
- its volumes, including anonymous ones, **with the data in them**.

The list names the volumes, because their data can't be recovered.

weka keeps volumes and networks that other worktrees may share: external ones, and those with their own `name` in the Compose file.
It also keeps every volume of a dev container that doesn't use Compose.

It also removes the images that were built for the worktree, unless you pass `--keep-images` or choose to keep them.
They can be built again from the same files, and Docker's build cache is kept, so that is usually quick.
weka keeps images that were pulled, base images, and those with an `image` name of their own in the Compose file, because other worktrees may use them.
If an image can't be removed, weka warns and carries on.

If Docker fails part of the way, the worktree is kept, and running `weka rm` again removes the rest.
With `--force`, weka warns about what may be left behind and removes the worktree anyway.
A worktree that never had a dev container can be removed without Docker.
weka records in git's own data for each worktree which containers it made, so it finds them after `git worktree move` too, and never removes another worktree's.
If Docker has a container or volumes under the worktree's name that no worktree is recorded for, `weka rm` refuses.
Run `weka up` first if they belong to this worktree, or pass `--force` to remove the worktree and leave them.
If a container appears while `weka rm` waits for your answer, it stops, so run it again.

## prune

`weka prune` removes worktrees whose branches are merged into the default branch, or whose upstream was deleted.
A branch is merged when its tip is strictly behind the default branch.
A branch whose tip is the same commit as the default branch isn't merged, so prune leaves it alone.
That covers a new branch with no commits, and a branch that was pushed and fast-forwarded into the default branch.
Use `--at-default` to remove those too.
Before it looks, it fetches from `origin` and prunes stale remote branches.
If the fetch fails, it warns and continues with the state it has.

Each worktree it removes also has its branch deleted, unless you choose to keep the branches.
Unless you pass `--yes`, prune first lists every worktree it will remove, with its containers, networks, volumes and images, and the worktrees it skips.
Then it asks the same questions as [`weka rm`](#rm), once for all the worktrees.
Here, Enter removes the branches too.

- `--at-default` also removes worktrees whose branch tip is the same commit as the default branch's tip.
- `--all` also considers worktrees that aren't merged or gone upstream (never the default branch's worktree), such as an unmerged branch with nothing unpushed.
- `--dry-run` lists what would be removed, including containers, networks, volumes and images, and what would be skipped. It changes nothing.
- `--yes` asks nothing. It removes every worktree that prune would list, with its containers, networks, volumes (**and the data in them**), images and branch. Pass `--keep-images` to keep the images. It still skips worktrees with uncommitted, unpushed or unmerged work, unless you also pass `--force`. Run `weka prune --dry-run` first to see what would go.
- `--force` removes worktrees that have uncommitted, unpushed or unmerged work, that have submodules, or whose containers can't be checked or removed.

Without `--force`, a worktree with any of that work is listed as skipped, with its reasons.
The worktree the current folder is in is always skipped.
When nothing is left to remove, prune prints `Nothing to prune`.

Like [`weka rm`](#containers-and-volumes), prune removes the dev container of each worktree it removes, deletes its Compose project's volumes and the images built for it, and releases its host ports.
If a container can't be checked or removed, prune keeps that worktree, continues with the others, and exits with a non-zero code.

## up

`weka up [<branch or name>]` starts the dev container for a worktree.
It defaults to the current worktree.
weka runs dev containers only in worktrees, so `weka up` refuses the primary clone.

`weka up` uses the target worktree's own `weka.json`.
It needs a [`devcontainer` section](weka-json.md#devcontainer).

weka knows a worktree's container and ports by its folder name.
When two worktrees have folders with the same name, ignoring case, `weka up` and `weka down` refuse both.
Rename one with `git worktree move`.
Names that differ only in characters that Docker doesn't allow, such as `my feature` and `my-feature`, count as the same.
They also refuse a worktree whose folder name another worktree had before it was moved, because that worktree's container still has the name.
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

## shell

`weka shell [<branch or name>]` opens a shell in a worktree's dev container.
It defaults to the current worktree.
The shell is the login shell of the container's user, or else `bash`, or else `sh`.
It starts in the container's workspace folder.

`weka shell` exits with the shell's exit code.
If the container isn't running, it says so and exits with an error, so run `weka up` first.

## exec

`weka exec [<branch or name>] -- <command>` runs a command in a worktree's dev container.
It defaults to the current worktree.
Everything after `--` reaches the container unchanged.
No shell reads it there, so for pipes or variables run one yourself:

```sh
weka exec -- sh -c 'echo "$HOME" | wc -c'
```

The command starts in the container's workspace folder, whichever subfolder you run `weka exec` from.

In PowerShell, `weka setup` offers to add a block to your profile that makes `weka exec -- <command>` work as it is written here.
Without that block, quote every `--`, as in `weka exec '--' npm test '--' --watch`.
PowerShell removes the first unquoted `--` that it passes to a script, and npm's launcher for weka is one.

It uses weka's own input and output, so you can pipe to and from it.

`weka exec` exits with the command's exit code.
If the container isn't running, it says so and exits with an error, so run `weka up` first.

## code

`weka code [<branch or name>]` opens a worktree in VS Code, inside its dev container.
It defaults to the current worktree.
If the container isn't running, weka says so and does what [`weka up`](#up) does first.
If that fails, VS Code isn't opened.
A running container is used as it is, so run `weka up` to apply changes to `weka.json`.

It needs VS Code's `code` command on `PATH`, and the [Dev Containers extension](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers).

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

On Windows, it also offers to add a block to your PowerShell profiles, so that `weka exec -- <command>` works without quotes.
The block is between `# BEGIN WEKA MANAGED BLOCK` and `# END WEKA MANAGED BLOCK`, and weka never changes anything outside it.
It loads `weka.ps1` from weka's folder in `%LOCALAPPDATA%`, which defines a `weka` function that puts the dropped `--` back.
It asks first, and only in a terminal.
Running `weka setup` again updates the block and `weka.ps1` without asking, and replaces any changes you made to them.
To undo it, remove the block.

Running it again is safe.
On a repository that is already set up it prints nothing and changes nothing, but offers the PowerShell block again if you don't have it.

It exits with an error when:

- Any prerequisite is missing: `git`, Docker or a Docker-compatible CLI (such as Podman, which provides a `docker` command), or Node.js 22.18.0 or later.
- There is no URL and the current folder isn't in a git repository.
- It is run from a linked worktree and its primary clone can't be found.
- The clone target exists and isn't a git clone.
- The clone target is a clone of a different repository, or has no `origin` remote. It is left untouched; run `weka setup` inside it to adopt it.
- The running weka is older than `minimumVersion` in the cloned `weka.json`.
  The clone is kept.
