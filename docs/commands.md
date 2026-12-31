# Commands

Run `weka --help` to list the commands, or `weka <command> --help` for one command's arguments and options.

`<branch or name>` is a worktree's branch or folder name.
When you leave it out, the command uses:

- **The worktree or [primary clone](#weka-up-branch-or-name) you are in:** `up`, `down`, `shell`, `exec`, `code`, `env` and the harnesses
- **The primary clone:** `cd` and `path`
- **Whatever you [answer](#prompts):** `new` and `rm`

The **primary clone** is the original clone of the repository, which the worktrees are created from.

## All commands

### Set up a repository

```text
weka
├── init                                Create weka.json and the schema copy in this repository
└── setup [<url> [<dir>]]               Clone or adopt the primary clone, create its worktrees folder and set up your shell
```

### Manage worktrees

```text
weka
├── new <branch or name>                Create a worktree from a branch, or from the default branch, and start its dev container
│   ├── --from <branch>                 Create the branch from this one, instead of from the default branch
│   ├── --name <name>                   Name the worktree's folder and dev container this, instead of after the branch
│   ├── --code                          Open it in VS Code once its dev container has started
│   └── --shell                         Open a shell in the dev container once it has started
│
├── ls                                  List worktrees, with their dev containers and ports (alias list)
├── cd [<branch or name>]               Change to a worktree's folder (needs a shell function)
├── path [<branch or name>]             Print a worktree's folder
├── rm <branch or name>                 Remove a worktree and its dev container (alias remove)
│   ├── --force                         Remove it even with unmerged, unpushed or uncommitted changes, or when its container can't be removed
│   ├── --yes                           Ask nothing: remove the worktree with its containers, volumes and images, and keep the branch
│   ├── --delete-branch                 Also delete the branch
│   └── --keep-images                   Keep the images that were built for the worktree
│
└── prune                               Remove worktrees whose branches are merged or not on the remote, and their dev containers
    ├── --all                           Also consider every other worktree, including never-pushed work (never the default branch's worktree)
    ├── --at-default                    Also remove worktrees whose branch is at the default branch's tip
    ├── --dry-run                       List what would be removed and change nothing
    ├── --yes                           Ask nothing: remove the worktrees with their containers, volumes, images and branches
    ├── --force                         Remove worktrees that would be skipped as unsafe, or whose container can't be removed
    └── --keep-images                   Keep the images that were built for the worktrees
```

### Use the dev container

```text
weka
├── up [<branch or name>]               Start the worktree's dev container
│   ├── --code                          Open it in VS Code once its dev container has started
│   ├── --rebuild                       Recreate the container even if nothing changed, and pull a newer base image
│   ├── --shell                         Open a shell in the dev container once it has started
│   └── --yes                           Don't ask before recreating a running container
│
├── down [<branch or name>]             Stop the dev container
├── shell [<branch or name>]            Open a shell in the dev container, starting it if needed
│   ├── --rebuild                       Recreate the container even if nothing changed, and pull a newer base image
│   └── --yes                           Don't ask before recreating a running container
├── exec [<branch or name>] -- <cmd>    Run a command in the dev container
├── code [<branch or name>]             Open the worktree's dev container in VS Code, starting it if needed
│   ├── --rebuild                       Recreate the container even if nothing changed, and pull a newer base image
│   └── --yes                           Don't ask before recreating a running container
├── env [<branch or name>]              List the environment variables that the dev container gets
│   └── --reveal                        Show the values that come from the host, instead of ********
└── claude [<branch or name>] [-- <args>]  Run Claude Code, or another harness by its name, starting the container if needed
```

### Other commands

```text
weka
├── completion <shell>                  Print a script that adds tab completion and `weka cd` to bash, zsh, fish or PowerShell
└── about [--laser]                     Print the weka logo, version and install location
```

## Prompts

In a terminal, Weka asks for a `<branch or name>` that you leave out and that has no default:

- `weka new` asks you to type a name.
- `weka rm` lists the worktrees with the status of their dev containers, without the worktree you are in.
  Type to filter the list by branch or folder name.
  With `--yes` it asks nothing, so it needs the name.

Press Ctrl+C or Ctrl+D to cancel.
The command then prints `Aborted` and exits with 1.

When stdin or stdout isn't a terminal, as in a script or a pipe, the command fails and says that the name is missing.

Before Weka removes a worktree or recreates a running container, it asks yes or no.
"No" is selected, so pressing Enter changes nothing.
After a yes, `weka rm` and `weka prune` show checkboxes for the branches and images to remove as well.
Use the arrow keys to move, Space to check or uncheck, and Enter to confirm.

Without a terminal, these questions are plain text that a script can answer with `y` or `n` on stdin.
Input that ends without an answer means no.

## `weka init`

`weka init` creates `weka.json` with the required keys, and the [other main keys](weka-json.md#keys) commented out.
Uncomment `devcontainer` and set it up before you run `weka new`, which needs it to start the dev container.

## `weka new <branch or name>`

If the name matches a local or remote branch, that branch is used.
Otherwise, a new branch is created from the [default branch](weka-json.md#default-branch).

The worktree goes in `worktreesFolder` from `weka.json`, or else in `<repo-name>.worktrees/` beside the clone.
Its folder is named after the branch, and `--name` overrides that:

```sh
weka new feature/long-branch-name --name short
```

The dev container is named after the folder, and the branch keeps its own name.
Other commands accept either name, and `weka ls` lists the worktree under its folder name.
`weka new` refuses a `--name` that is taken, or that can't be used as a folder and container name, such as one with a `/`.

`--code` opens the worktree in VS Code once its dev container has started, as [`weka code`](#weka-code-branch-or-name) does:

```sh
weka new my-branch --code
```

Without VS Code's `code` command on `PATH`, `weka new --code` fails before it creates anything.
If VS Code fails to open, the worktree and its running dev container are kept, so run `weka code` to try again.

`--shell` opens a shell in the dev container once it has started, as [`weka shell`](#weka-shell-branch-or-name) does, and `weka new` exits with the shell's exit code:

```sh
weka new my-branch --shell
```

With `--code` too, VS Code opens first.
If it fails to open, no shell opens.

When the dev container has started, `weka new` lists commands to run next.
They include one for each [harness](harnesses.md) in the new worktree's `weka.json`, and `weka claude`, which is built in.

If the dev container can't start, the worktree is kept.
Fix the problem, then run [`weka up`](#weka-up-branch-or-name), or `weka code` if you passed `--code`.

## `weka cd [<branch or name>]`

`weka cd` changes to the worktree's folder.
Without a name, it goes to the primary clone.

A program can't change the folder of the shell that started it, so `weka cd` needs a shell function.
The script that [`weka completion`](#weka-completion-shell) prints has it, for bash, zsh, fish and PowerShell.
[`weka setup`](#your-shell) can add it to your shell.
Without the function, `weka cd` fails and says how to load it.

`weka cd` and `weka path` also work when `weka.json` is missing or invalid.

## `weka path [<branch or name>]`

`weka path` prints the worktree's folder and nothing else.
Without a name, it prints the primary clone's.

It finds the same folder as [`weka cd`](#weka-cd-branch-or-name), but only prints it, so it needs no shell function.
Use it in scripts, or to pass a folder to another program:

```sh
cd "$(weka path try-a)"
```

## `weka rm <branch or name>`

`weka rm` fetches from `origin` first, so that it judges the worktree's branch against the remote as it is now.
If the fetch fails, it warns and carries on.

By default, Weka won't remove:

- the primary clone
- the worktree you are in
- a locked worktree (run `git worktree unlock` first)
- a worktree with a missing or broken `.git` file (run `git worktree repair` first)
- a worktree with initialised submodules (override with `--force`)
- a worktree with uncommitted, unpushed or unmerged work (override with `--force`)
- a worktree whose dev container can't be checked or removed, for example because Docker isn't running (override with `--force`)

### Containers and volumes

For a Compose config, `weka rm` removes the whole Compose project: its containers, networks and volumes, including anonymous volumes.
**The data in the volumes can't be recovered.**

It keeps what other worktrees may share:

- external volumes and networks, and those with their own `name` in the Compose file
- pulled and base images, and those with their own `image` name in the Compose file
- all volumes of a dev container that doesn't use Compose

It also removes the temporary folder that the dev container CLI used for the worktree, called `weka-devcontainer-…`, unless its dev container may be left behind.

`weka rm` also refuses when Docker has a container or volumes with the worktree's name, but Weka has no record of creating them.
If they belong to the worktree, run `weka up` to record them, then run `weka rm` again.
If they don't, pass `--force` to remove only the worktree.

### Merged branches

`weka rm` and `weka prune` count a branch as merged when its changes are in the default branch.
This includes squash merges and rebases.
Weka checks two things:

- the default branch has the branch's patches, one for each commit or one for all of them together
- merging the branch wouldn't change any files of the default branch

This needs git 2.39 or later.
With an older git, only a branch whose commits are in the default branch is merged.
Weka can't always tell that a branch was merged, for example when a conflict was resolved during the merge, or the default branch later changed the same lines.
Removing it then needs `--force`.

## `weka prune`

`weka prune` fetches from `origin` first, and **deletes the branches** of the worktrees it removes.
It removes the same [containers and volumes](#containers-and-volumes) as `weka rm`, and `--yes` deletes their data without asking.

It lists all the worktrees it will remove or skip, then asks once whether to remove the worktrees, their branches and their images.

The worktree you are in is always skipped.

It removes a worktree if its branch is merged, or if the branch's upstream isn't on the remote.
The second includes a new branch from `weka new` that you haven't pushed, if the repository has an `origin`, but only while it has no work of its own:
no uncommitted changes, and no commits outside the default branch and the pushed branches.
It skips a worktree with uncommitted, unpushed or unmerged work, unless you pass `--force`.
A never-pushed branch with work of its own is only considered with `--all`.
Removing a worktree also deletes its ignored files, such as `.env`.

## `weka up [<branch or name>]`

`weka up` uses the [`devcontainer` section](weka-json.md#devcontainer) of the `weka.json` in the worktree or primary clone.
In the primary clone, `weka up` without a name starts the primary clone's own dev container.
From elsewhere, name the primary clone by its folder name or branch, and a worktree with the same name wins.
`weka down`, `weka shell`, `weka exec` and the other commands that use a dev container work the same way.
`weka rm` and `weka prune` never remove the primary clone's.

Weka identifies containers and ports by the worktree's folder name.
`weka up` and `weka down` refuse a worktree when another one has the same folder name, or had it before it was moved.
Case and characters that Docker doesn't allow are ignored, so `my feature` and `my-feature` count as the same name.
To fix this, rename one of the folders with `git worktree move`.

`weka up --code` also opens the worktree or primary clone in VS Code once its dev container has started, as [`weka code`](#weka-code-branch-or-name) does:

```sh
weka up --code
```

Without VS Code's `code` command on `PATH`, `weka up --code` fails before it starts anything.
If VS Code fails to open, the dev container is kept, so run `weka code` to try again.
If you answer no to [recreating the container](#image-and-container), VS Code opens the container that was kept, or doesn't open when that one is stopped.

`weka up --shell` opens a shell in the dev container once it has started, as [`weka shell`](#weka-shell-branch-or-name) does:

```sh
weka up --shell
```

`weka up --shell` exits with the shell's exit code.
If you answer no to recreating the container, the shell opens in the container that was kept, or doesn't open when that one is stopped.
With `--code` too, VS Code opens first.
If it fails to open, no shell opens.

### initializeCommand

`initializeCommand` runs on your machine **twice** on each `weka up`: once by Weka, before it builds anything, and once by the dev container CLI.
[`weka shell` and `weka code`](#checking-the-container) run it too, even when the container is already running.
Make it safe to repeat.
If it fails, `weka up` stops.

A string runs in your shell, and a list runs without one.
The entries of an object run one after another.
Weka replaces `${localWorkspaceFolder}`, `${localWorkspaceFolderBasename}`, `${localEnv:NAME}` and `${localEnv:NAME:default}`.

### Generated files

`weka up`, `weka shell` and `weka code` write these files in the worktree or primary clone, and overwrite any edits to them:

- `.devcontainer/devcontainer.json`
- `.devcontainer/weka.compose.override.yml`, for a Compose config
- the [schema copy](weka-json.md#json-schema)

It refuses to run when either `.devcontainer` file is committed.
Move the contents into the `devcontainer` section of `weka.json`, run `git rm --cached` on the file, and add it to `.gitignore`.

In the primary clone, it also refuses to overwrite a `.devcontainer/devcontainer.json` that Weka didn't generate.
Move its contents into `weka.json` in the same way, and delete the file.

### Image and container

`weka up` builds the image with Docker's build cache, or pulls it if it is missing and there is nothing to build.
It reuses the existing container, unless the image or config has changed or the last setup didn't finish.
In those cases, it recreates the container and tells you why.

Losing the build cache doesn't count as a change, as long as the build gives the same files.
This needs Docker with Buildx and the containerd image store, and for a Compose config, a Docker Compose with `docker compose build --print`.

Recreating the container:

- loses anything you installed in it by hand
- runs `postCreateCommand` again
- keeps the worktree and named volumes
- loses the dev container's own anonymous volumes, so use named volumes for data you want to keep

If the container, or another service of its Compose project, is running, `weka up` asks before it recreates it.

### Ports

Each port in [`ports`](weka-json.md#ports) gets a host port that stays the same for the worktree.
It is published on your machine's `127.0.0.1` only, so `http://localhost:<host port>` works in your browser, and other machines on your network can't connect to it.
If another program takes it while the container is stopped, Weka picks a new one, recreates the container and warns you.

### Colours and title

Each worktree has a colour, derived from its branch name, or from its `--name` if `weka new` got one.
Both the name and the colour stay the same when you rename the branch or check out another one.
A worktree that has had no branch checked out since Weka first saw it uses its folder name.

`weka up` writes the colour to the VS Code settings in `.devcontainer/devcontainer.json`, and the [colours in your `weka.json`](weka-json.md#vs-code-colours) win.
You don't need `weka code`: a window that you open with `code .` gets the colour once you reopen it in the container.
A local window stays uncoloured, because VS Code applies these settings only in the container.

In VS Code's terminals in the container, and in [`weka shell`](#weka-shell-branch-or-name), bash, zsh and fish show the name in its colour before each prompt, so you can see it beside each command as you scroll back.
`weka shell` also prints it once as it starts.

To show the name your own way, for example in a Starship or Powerlevel10k theme, use these variables, which interactive shells in the container have:

| Variable          | Value                                          |
| ----------------- | ---------------------------------------------- |
| `WEKA_NAME`       | The worktree's name                            |
| `WEKA_COLOR`      | Its colour, as `#rrggbb`                       |
| `WEKA_TEXT_COLOR` | `#ffffff` or `#000000`, for text on the colour |

Set `WEKA_PROMPT=0` in your dotfiles to keep Weka out of your prompt.
With `NO_COLOR`, the name is in brackets, without colour.
In bash, a theme that builds the prompt anew each time shows the name from the second prompt.
Powerlevel10k's transient prompt removes the name from earlier commands.
With a Powerlevel10k prompt of two lines, the name goes just before the cursor.
In a prompt of your own, put the variables in single quotes, as in `PS1='$WEKA_NAME> '`, so that a branch name can't run commands.
If your dotfiles replace bash's `PROMPT_COMMAND` instead of adding to it, bash shows no name.

For that, `weka up` runs as root in the container and edits the system-wide startup files of the shells that are installed: bash, zsh and fish.
These are, for example, `/etc/bash.bashrc`, `/etc/zsh/zshrc` and `/etc/fish/conf.d/weka.fish`.
In bash's and zsh's files, it changes only what is between `# BEGIN WEKA MANAGED BLOCK` and `# END WEKA MANAGED BLOCK`.
It doesn't touch the home folder, so your dotfiles can replace `~/.bashrc` and `~/.zshrc`.
On Fedora and RHEL, bash shows the name only if `~/.bashrc` reads `/etc/bashrc`, as the default one does.
If `weka up` can't edit a file, it warns you and carries on.
A container that you rebuild from VS Code has no name or variables until the next `weka up`.

The colours are never a reason to recreate a container.
A container from before Weka had colours, or from before the name was in the prompt, gets that in its terminals at the next `weka up`.
Its VS Code window may stay uncoloured until the container is recreated, for example with `weka up --rebuild`.

### Git

Git works inside the container, because Weka mounts the repository's git directory.
`weka up` also has git trust the workspace, even when another user owns its files.

Don't run `git worktree prune` inside a container.
It can't see the other worktrees, so it would remove their records.

On Windows, files with CRLF line endings show as modified in the container.
To avoid that, set the line endings in `.gitattributes`, for example `* text=auto eol=lf`.

`weka up` gives git in the container your name, your email and your [GitHub login and commit signing](github.md).

### Network

`weka up` limits the hosts that the container can connect to, before it runs commands such as `postCreateCommand`.
See [Network](network.md).

### Compose

- `workspaceFolder` can't contain `${...}` variables.
- A service can't declare `ports`. Use [`ports`](weka-json.md#ports) in `weka.json`.
- Weka sets `COMPOSE_PROJECT_NAME` for each worktree, and ignores yours.
- When a config stops using Compose, Weka stops the old services but doesn't remove them.

### Errors

`weka up` also fails when:

- a Compose config is used with Buildx 0.37.2 or later and Docker Compose older than 5.7.0, with the message `additional privileges requested` (upgrade Docker Compose)
- the path of the worktree or the git directory contains a comma
- the container's [network can't be limited](network.md#what-it-needs)

## `weka down [<branch or name>]`

For a Compose config, `weka down` stops all the project's containers.
It doesn't remove containers or free their host ports.

## `weka shell [<branch or name>]`

`weka shell` first [checks the container](#checking-the-container).
It then starts the user's login shell in the workspace folder, and falls back to `bash`, then `sh`.
In a terminal, it shows the worktree's [name in its colour](#colours-and-title) at the top, or without colour when `NO_COLOR` is set.
With `sh`, or another shell that `weka up` didn't set up, the name is printed once.

### Checking the container

`weka shell` and `weka code` create or start the container when it isn't running, as [`weka up`](#weka-up-branch-or-name) does.
They also build its images, using the cache, to find out whether the [configuration or an image changed](#image-and-container).
When one did, or a stopped container's setup didn't finish, they recreate it.
They ask first when other processes could be running in it.
If you answer no, they open the container that was kept, or fail when that one is stopped.
When there is no one to ask, because stdin isn't a terminal, they keep it and warn.

A running container that is up to date is left as it is, so its lifecycle commands don't run again.
Changes to the `cli`, git and harness settings alone don't recreate it, so run `weka up` to apply them.
A running container whose setup didn't finish, and that is otherwise up to date, is opened with a warning, because another terminal may still be setting it up.
`initializeCommand` does run, because the build may need it.
Neither command pulls newer base images unless you pass `--rebuild`, which recreates the container as `weka up --rebuild` does.
`--yes` recreates a running container without asking, also when there is no one to ask:

```sh
weka shell --rebuild --yes
```

If the check fails, for example because a Dockerfile doesn't build or `initializeCommand` fails, they warn and open the running container as it is.
They stop with the error when the container wasn't running, when you passed `--rebuild`, or when the failure came after the old container was removed.

### Shell history

bash, zsh and fish keep their history in a folder on your machine, so it outlives the container.
All of a repository's worktrees share it, in `weka shell` and in VS Code's terminals.
Other repositories have their own.

zsh and fish save each command when it starts, and bash when it ends, so they survive when Weka recreates the container.
Another worktree's commands show up in the shells that you open after that, or at once in zsh with `share_history`.

The folder is `history/<repository>-<hash>` in Weka's state folder:

| System          | State folder                                          |
| --------------- | ----------------------------------------------------- |
| Linux and macOS | `$XDG_STATE_HOME/weka`, or else `~/.local/state/weka` |
| Windows         | `%LOCALAPPDATA%\weka`                                 |

`WEKA_STATE_DIR` sets another state folder.
`weka rm` and `weka prune` keep the history.
To clear it, delete the files in the repository's folder.

- Any code in the container can read and change the history of all the repository's worktrees, so don't type secrets into commands.
- Only the dev container's user shares it, not `root` in a `sudo` shell.
- A `HISTFILE` outside the home folder, such as one from `containerEnv`, is left alone. In bash, so is any `HISTFILE` that your own startup files set.
- bash needs a system-wide startup file in the image, which most have. `weka up` warns when there is none.
- `weka up` also warns when the container's user can't write to the folder. That user then has a history that is lost with the container.

## `weka exec [<branch or name>] -- <command>`

The container must be running.
The command runs in the workspace folder, and `weka exec` exits with its exit code.

`weka exec`, `weka shell` and the [harnesses](harnesses.md) set `TERM` and `COLORTERM` in the container to match your terminal's colours, unless `weka.json` sets them.

Everything after `--` is passed on unchanged, without a shell.
For pipes or variables inside the container, run a shell yourself:

```sh
weka exec -- sh -c 'echo "$HOME" | wc -c'
```

PowerShell drops the first unquoted `--`.
Either let [`weka setup`](#your-shell) fix that, or quote every `--`, as in `weka exec '--' npm test '--' --watch`.

## `weka code [<branch or name>]`

`weka code` first [checks the container](#checking-the-container), and then opens it in VS Code.
See [colours and title](#colours-and-title) for the colour of the window.

Closing the window leaves the container running, until you run [`weka down`](#weka-down-branch-or-name).
To have VS Code stop it instead, set [`shutdownAction`](https://containers.dev/implementors/json_reference/) in the `devcontainer` section to `stopContainer`, or `stopCompose` for a Compose config.

It needs VS Code's `code` command on `PATH`, and the [Dev Containers extension](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers).

In WSL with VS Code on Windows, weka gives VS Code the Windows form of the worktree's path, such as `\\wsl.localhost\Ubuntu\home\me\repo.worktrees\my-branch`.
If your Windows `.ssh\known_hosts` is empty, `weka up` and `weka code` also create an empty one in the container.
Otherwise the Dev Containers extension ends its own connection while it copies yours, and the first window fails to open.

## `weka claude [<branch or name>] [-- <args>]`

`weka claude` runs Claude Code in the worktree's dev container, and starts the container if it isn't running.
Each harness in [`weka.json`](weka-json.md#harnesses) gets a command like it, such as `weka opencode`.

Everything after `--` goes to the harness:

```sh
weka claude my-branch -- --resume
```

It exits with the harness's exit code, or with 127 when the program isn't in the container.
See [Harnesses](harnesses.md) for how to install one and sign in.

## `weka env [<branch or name>]`

`weka env` lists the variables from the [`env` section](weka-json.md#env) of the worktree's `weka.json`, and those that Weka sets itself:

```text
GITHUB_TOKEN=******** (host WEKA_GITHUB_TOKEN, session)
LOG_LEVEL=debug (weka.json, container)
NPM_TOKEN isn't set (host WEKA_NPM_TOKEN, setup)
WEKA_DEVCONTAINER=1 (weka, container)
```

After each value is where it comes from, and its [lifetime](weka-json.md#lifetime).
Values from the host are masked, because they can be secrets.
`--reveal` shows them.

It reads `weka.json` and the environment that you run it in, not the container.
So it shows what the container would get from `weka up` now, which can differ from what a running container has.
It doesn't list variables from `containerEnv` or `remoteEnv` in the `devcontainer` section, or those that [harnesses](harnesses.md#variables) forward.

## `weka setup [<url> [<dir>]]`

Without a URL, it uses the clone you are in, or the primary clone of the worktree you are in.

The worktrees folder is `worktreesFolder` from `weka.json`, or `<repo-name>.worktrees/` beside the clone.

It needs `git`, Node.js 22.18.0 or later, and Docker or [Podman](#podman).

### Your shell

In a terminal, `weka setup` offers to add [tab completion](#weka-completion-shell) and [`weka cd`](#weka-cd-branch-or-name) to your shell, and pressing Enter says yes:

| Shell                                         | What it changes                                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| bash                                          | A block in `~/.bashrc`, or on macOS in the first of `~/.bash_profile`, `~/.bash_login` and `~/.profile` |
| zsh                                           | A block in `.zshrc`, which also runs `compinit` when nothing before it has                              |
| fish                                          | The file `conf.d/weka-completion.fish` in fish's config folder                                          |
| PowerShell and Windows PowerShell, on Windows | A block in the profile of each                                                                          |

On macOS and Linux, it sets up your login shell, which `$SHELL` names.
It does nothing when your startup file already has the line from [below](#weka-completion-shell).

In PowerShell, the block also makes `weka exec -- <command>` work without quotes.

Don't edit what is between `# BEGIN WEKA MANAGED BLOCK` and `# END WEKA MANAGED BLOCK`, because running `weka setup` again overwrites it.
Run it again after you update Weka, to update the completion script as well.
To undo it, remove the block, or fish's file.

## Podman

Weka is tested with Podman 4.9, 5 and 6.2 on Linux, and with Podman 6.2 on Windows.
Other versions may work, but they aren't tested, and neither is Podman on macOS.

Weka runs `podman` when `docker` isn't on `PATH`.
With both installed, it runs `docker`.

A config that uses Compose also needs:

- Docker Compose, which `podman compose` runs. With Buildx 0.37.2 or later, it must be 5.7.0 or later. `podman-compose` isn't supported, so `PODMAN_COMPOSE_PROVIDER` must be the path of `docker-compose` if Podman picks another one.
- Podman's API service: `systemctl --user enable --now podman.socket`.
- For a service with a `build`, this in `~/.config/containers/containers.conf`, then `systemctl --user restart podman.service`. Without it, the dev container CLI can't find the image that Compose built.

  ```toml
  [engine]
  compat_api_enforce_docker_hub = false
  ```

On distributions with SELinux, such as Fedora, a container can't read the folders that are mounted from your machine, because they don't have the label that SELinux expects.
So on Linux, Weka turns off SELinux labels for the dev container's service in a Compose config, and the dev container CLI does the same for other configs.
The alternative, `:z` on each mount, would change the labels of your own files.

### File ownership

Without root, Podman gives the container's users other IDs than yours.
A user other than root in the container then doesn't own the worktree's files, and git can't write to the repository's config.
To fix that, a `keep-id` user namespace gives the owner of the files the same ID as the container's user:

| Your machine | Config                   | User namespace              | Set by                |
| ------------ | ------------------------ | --------------------------- | --------------------- |
| Linux        | Compose                  | `keep-id`                   | Weka                  |
| Linux        | An image or a Dockerfile | `keep-id`                   | The dev container CLI |
| Windows      | Any                      | `keep-id:uid=1000,gid=1000` | Weka                  |

On Linux, you own the files, and the dev container CLI changes the ID of the container's user to yours.
On Windows, the user of the Podman machine owns them, and the CLI doesn't change any IDs.
So Weka assumes that the container's user has the ID 1000, as the first user in most images does.

Weka sets a user namespace only when all of these are true:

- Podman runs without root. On Windows, that means a rootless Podman machine, which is the default.
- `remoteUser` or `containerUser` in the `devcontainer` section of `weka.json` names a user other than root.
- You haven't set one yourself, with `userns_mode` in your Compose file, or with `--userns`, `--uidmap` or `--gidmap` in the section's `runArgs`.

With `keep-id`, Podman 6.2 and later run a Compose service that sets no `user` as your user, not as the image's user.
If the service's command needs root, set `user: root` on it.
`remoteUser` still says who your shells and commands run as.

On Windows, if the container's user has another ID, set it with [`podman`](weka-json.md#podman) in `weka.json`.

### Known limits

- Podman 5.5 and later fetch a newer base image whenever they build a Dockerfile, not only with `weka up --rebuild`. The next `weka up` can then ask to recreate the container.
- With Podman 4.9, recreating the dev container of a Compose config recreates the other services' containers too. Their volumes are kept.
- Losing the build cache can count as a changed image, so that `weka up` asks to recreate the container.
- Podman doesn't assume Docker Hub for an image name without a registry, such as `myteam/base`. Write `docker.io/myteam/base`, or add `docker.io` to `unqualified-search-registries` in `registries.conf`. Many popular images work without this.

## `weka completion <shell>`

`weka completion <shell>` prints a script that adds tab completion and [`weka cd`](#weka-cd-branch-or-name) to a shell.
`<shell>` is `bash`, `zsh`, `fish` or `powershell`.
[`weka setup`](#your-shell) can install it for you.
To do it yourself, follow the steps below, which are also at the start of the script.
It asks weka for the candidates each time you press Tab, so new commands and options are completed without installing it again.

To do both, the script defines a function named `weka`, which passes every other command on to the program.

Tab completes:

- commands and their options, and the harnesses in the current folder's `weka.json`;
- worktree names, for commands that take a `<branch or name>`;
- branches that don't have a worktree yet, local or on `origin`, for `weka new`;
- every branch, local or on `origin`, for `weka new --from`;
- file names, where weka has nothing to offer, such as after `--` in `weka exec`, but never for `weka cd` and `weka path`.

A worktree completes by its branch, and also by its folder name when that doesn't come from the branch it has checked out, as with `weka new --name` or after you switch its branch.
A folder name that Weka made from that branch is completed only when nothing else matches what you typed.
Completion only reads the repository.
It doesn't fetch, so a new branch on `origin` appears after your next `git fetch`.

### bash

Add this line to `~/.bashrc`, or on macOS to `~/.bash_profile`:

```sh
eval "$(weka completion bash)"
```

It works in bash 3.2 and later.

### zsh

Add these lines to `~/.zshrc`.
Leave out the first one if your `~/.zshrc`, or a framework that it loads, already runs `compinit`.

```sh
autoload -Uz compinit && compinit
eval "$(weka completion zsh)"
```

### fish

Add this line to `~/.config/fish/config.fish`:

```sh
weka completion fish | source
```

Don't save it in `~/.config/fish/completions` instead.
fish only loads that folder at the first completion, so `weka cd` wouldn't work before that.

### PowerShell

Add this line to your profile, the file that `$PROFILE` names:

```powershell
weka completion powershell | Out-String | Invoke-Expression
```

It works in Windows PowerShell 5.1 and in PowerShell 7.
Names that PowerShell can't pass on unchanged aren't completed.
Those are names with a `"` in Windows PowerShell, and with characters such as `&` or `%` when you run `weka.cmd`.
