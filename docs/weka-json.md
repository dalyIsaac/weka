# weka.json

`weka.json` configures Weka for a repository.
`weka init` creates it at the repository root, with the optional sections commented out for you to fill in.
Commit it to git.
Comments and trailing commas are allowed.

Weka looks for it in the current folder, then in each parent folder up to the repository root.

## Example

```jsonc
{
  "$schema": "./.weka/schema.json",
  // The oldest weka that may run in this repository.
  "minimumVersion": "0.1.2",
  "worktreesFolder": "worktrees",
  "ports": {
    "web": 3000,
    "api-server": 8080,
  },
  "env": {
    "NPM_TOKEN": { "fromHost": "WEKA_NPM_TOKEN", "lifetime": "setup" },
  },
  "cli": {
    "kaka": "tools/kaka.mts",
  },
  "devcontainer": {
    "image": "mcr.microsoft.com/devcontainers/javascript-node:22",
    "remoteUser": "node",
    "postCreateCommand": "npm ci",
    "customizations": {
      "vscode": {
        "extensions": ["dbaeumer.vscode-eslint"],
      },
    },
  },
}
```

## Keys

| Key               | Required | Type              | Meaning                                                                                                          |
| ----------------- | -------- | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `$schema`         | No       | string            | The [JSON Schema](#json-schema), for editors                                                                     |
| `minimumVersion`  | Yes      | semver (`x.y.z`)  | The [oldest Weka](#minimum-version) that may run here                                                            |
| `worktreesFolder` | No       | string            | The folder for worktrees, relative to the repository root. Defaults to `<repo-name>.worktrees/` beside the clone |
| `defaultBranch`   | No       | string            | The [branch](#default-branch) that new worktrees start from                                                      |
| `ports`           | No       | object            | The [ports](#ports) that the dev container listens on                                                            |
| `env`             | No       | object            | The [environment variables](#env) of the dev container                                                           |
| `cli`             | No       | object            | Your own [commands](#cli) for the dev container                                                                  |
| `network`         | No       | object or `false` | The hosts that the dev container can [connect to](#network)                                                      |
| `podman`          | No       | object            | The ID of the [container's user](#podman), for Podman on Windows                                                 |
| `updateCheck`     | No       | object            | How often Weka [checks the primary clone](#update-check) for updates                                             |
| `harnesses`       | No       | object            | The [coding agents](#harnesses) that `weka <name>` runs                                                          |
| `devcontainer`    | No       | object            | The [dev container](#devcontainer) of each worktree                                                              |

### Minimum version

Every command except `weka init` and `weka about` refuses to run when Weka is older than `minimumVersion`, and prints the upgrade command:

```sh
npm install --global @dalyisaac/weka@latest
```

### Ports

`ports` maps names to container ports:

```jsonc
"ports": {
  "web": 3000,
  "api-server": 8080,
},
```

Names are lowercase kebab-case and start with a letter.
Each port number can have only one name.

`weka up` reserves a [host port](commands.md#ports) in each worktree for each of them, and sets two variables in the container:

| Variable                    | Value                              |
| --------------------------- | ---------------------------------- |
| `WEKA_PORT_API_SERVER`      | The container port of `api-server` |
| `WEKA_HOST_PORT_API_SERVER` | The host port reserved for it      |

### env

`env` sets environment variables in the dev container.
Each key is a name inside the container:

```jsonc
"env": {
  // Only for setup, for example to install private packages.
  "NPM_TOKEN": { "fromHost": "WEKA_NPM_TOKEN", "lifetime": "setup" },
  // Read again for each shell.
  "GITHUB_TOKEN": { "fromHost": "WEKA_GITHUB_TOKEN", "lifetime": "session" },
  // The host's value if it is set, or else "debug".
  "LOG_LEVEL": { "fromHost": "WEKA_LOG_LEVEL", "value": "debug" },
},
```

| Property   | Meaning                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------- |
| `fromHost` | The variable to read from the environment that you run Weka in                                    |
| `value`    | The value, or the default when the `fromHost` variable isn't set. Don't put a secret here         |
| `lifetime` | Who can see the variable: `container` (the default), `session` or `setup`. See [below](#lifetime) |

Each variable needs `fromHost`, `value` or both.
Only the variables listed here are forwarded from the host.
A host variable that is set but empty counts as set.
If nothing sets a variable, `weka up` warns and leaves it out.
A variable here replaces one with the same name in `containerEnv`, or in `remoteEnv` for a `session` variable.
[`weka env`](commands.md#weka-env-branch-or-name) lists the result.

#### Lifetime

| `lifetime`  | Who can see it                                                                  | When a change on the host applies                  |
| ----------- | ------------------------------------------------------------------------------- | -------------------------------------------------- |
| `container` | Everything in the container                                                     | The next `weka up`, which recreates the container  |
| `session`   | `weka shell`, `weka exec`, VS Code's terminals and the lifecycle commands       | The next `weka shell` or `weka exec`               |
| `setup`     | Only the lifecycle commands, such as `postCreateCommand` and `postStartCommand` | The next time `weka up` runs one of those commands |

- `weka up` compares `container` variables with the environment that you run it in. From a terminal without the variable, it recreates the container without it. It asks first if the container is running.
- A `session` variable that was set at the last `weka up`, and isn't any more, is empty in a new shell.
- VS Code reads `session` variables from its own environment. A VS Code that was already open can have old values or none.
- VS Code's own "Rebuild Container" doesn't pass `setup` variables, and reads the others from VS Code's environment. Use `weka up --rebuild` instead.
- A Dockerfile's build steps don't get any of these variables.

#### Secrets

Weka never writes a value from the host to a file.
The generated `devcontainer.json` only refers to it, as `${localEnv:WEKA_NPM_TOKEN}`, and a hash shows Weka when one changes.
Values can still be seen in other places:

- `docker inspect` shows `container` variables, because Docker keeps them with the container.
- The dev container CLI passes values to `docker` as command arguments. While a command runs, other users of your machine may be able to see them.
- A lifecycle command can save or print a `setup` variable. Its output isn't masked.
- With `dockerComposeFile`, the dev container CLI writes `container` variables to a Compose file in your temporary folder, and breaks values with several lines.

#### Variables that Weka sets

Weka sets `WEKA_DEVCONTAINER` to `1` in every dev container, so a script can tell that it runs in one.
It also sets the [port variables](#ports).
`env` and `containerEnv` can't set these.

### cli

`cli` adds commands of your own to the dev container, such as a [custom CLI](custom-clis.md).
Each key is what people type, and each value is the Node.js file that it runs, relative to the repository root:

```jsonc
"cli": {
  "kaka": "tools/kaka.mts",
},
```

The file doesn't need to be executable.
The container needs `node`, and Node.js 22.18.0 or later for a TypeScript file.
A name has letters, digits, dots, hyphens and underscores, and can't be `weka` or `node`.

`weka up` puts the commands in `/usr/local/bin` in the container, as root:

- Changes to the file apply right away. Changes to `cli` apply at the next `weka up`, which doesn't recreate the container for them.
- It removes a command that is no longer in `cli`.
- If the image already has a file with that name in `/usr/local/bin`, `weka up` leaves it alone and warns you.
- It adds the commands after the lifecycle commands have run, so `postCreateCommand` can't use them.
- A container that you rebuild from VS Code doesn't have them until the next `weka up`.

### Default branch

New worktrees start from `defaultBranch`, and `weka prune` and the merged checks compare with it:

```jsonc
"defaultBranch": "develop",
```

Without it, Weka uses the first of these that exists: `origin/HEAD`, git's `init.defaultBranch`, `main`, `master`, the current branch.

### Update check

Weka fetches the primary clone's default branch at most once every `intervalMinutes` (default 1440):

```jsonc
"updateCheck": {
  "intervalMinutes": 1440,
},
```

It runs with every command except `weka init`, `weka setup` and `weka about`.

It fast-forwards the clone only when the clone is on the default branch, with no local commits and no uncommitted changes to tracked files.
Otherwise it warns and changes nothing.

### Harnesses

`harnesses` maps a command name to a program in the dev container:

```jsonc
"harnesses": {
  // Runs with `weka opencode`.
  "opencode": {
    "command": ["opencode"],
    "env": ["ANTHROPIC_API_KEY"],
    "copy": ["~/.config/opencode"],
    "persist": ["~/.local/share/opencode"],
  },
  // Only a command.
  "my-agent": ["node", "tools/my-agent.mts"],
},
```

| Key       | Meaning                                                                      |
| --------- | ---------------------------------------------------------------------------- |
| `command` | The program and its first arguments. It runs in the workspace folder         |
| `env`     | Environment variables to [forward](harnesses.md#variables) from your machine |
| `copy`    | Files and folders to [copy](harnesses.md#settings) from your home folder     |
| `persist` | Folders to [keep](harnesses.md#kept-folders) when the container is recreated |

Names are lowercase kebab-case and start with a letter.
A harness can't have the name or alias of a Weka command, such as `rm` or `list`.
Every command that reads `weka.json` fails until you rename it.

`claude` is built in.
Set `claude` to change it: a key that you leave out keeps its default.

### devcontainer

`devcontainer` takes the same properties as a `devcontainer.json` file, except these:

| Rejected                                                                                  | Why                                                       |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `features`, `overrideFeatureInstallOrder`                                                 | Dev container features aren't supported                   |
| `forwardPorts`, `portsAttributes`, `otherPortsAttributes`, `appPort`                      | Use [`ports`](#ports)                                     |
| `name`                                                                                    | Weka names each container                                 |
| `workspaceMount`                                                                          | Weka mounts the worktree and its git directory            |
| `--name` in `runArgs`                                                                     | Weka names each container                                 |
| `-p`, `-P`, `--publish`, `--publish-all` in `runArgs`                                     | Use [`ports`](#ports)                                     |
| `-l` or `--label` in `runArgs` with `weka.repo`, `weka.worktree` or `weka.config`         | Weka sets these labels to find containers and see changes |
| `WEKA_PORT_*` and `WEKA_HOST_PORT_*` in `containerEnv`, or with `-e`/`--env` in `runArgs` | Weka sets them from [`ports`](#ports)                     |
| `WEKA_DEVCONTAINER` in the same places                                                    | Weka [sets it](#variables-that-weka-sets) itself          |

`weka up` also rejects a Compose service that declares `ports`.

`initializeCommand` runs [twice](commands.md#initializecommand) on each `weka up`.

### network

`network` says which hosts the dev container can [connect to](network.md):

```jsonc
"network": {
  "allow": ["pypi.org", "files.pythonhosted.org"],
},
```

| Key        | Meaning                                                                                 |
| ---------- | --------------------------------------------------------------------------------------- |
| `allow`    | Hosts to allow: names, or IPv4 addresses or ranges such as `10.0.0.0/8`                 |
| `defaults` | Whether to also allow the [default hosts](network.md#default-hosts). Defaults to `true` |

`"network": false` turns the allowlist off.

### podman

With a rootless Podman machine on Windows, Weka makes the container's user the [owner of the worktree's files](commands.md#file-ownership).
It assumes that the user's ID is 1000.
If yours has another ID, set it here:

```jsonc
"podman": {
  "uid": 1001,
},
```

| Key   | Meaning                                                      |
| ----- | ------------------------------------------------------------ |
| `uid` | The ID of the user that `remoteUser` names. Defaults to 1000 |
| `gid` | The ID of the user's group. Defaults to the same as `uid`    |

To find the IDs, run `weka exec -- id`.

Docker doesn't need this, because it doesn't give the container's users other IDs by default.
Weka also ignores `podman` on Linux and macOS, and with a rootful Podman machine.

## Generated dev container config

`weka up` writes each worktree's `.devcontainer/devcontainer.json` from the `devcontainer` section, and `.devcontainer/weka.compose.override.yml` for a Compose config.
Add both to `.gitignore`, and don't edit them: `weka up` overwrites them, and refuses to run when they are committed.

If you already have a `devcontainer.json`, move its contents into `weka.json` and delete it.

### VS Code and ports

When there are [`ports`](#ports), `weka up` adds two settings to `customizations.vscode.settings`.
Without them, VS Code takes a host port that a program prints for a port in the container, and forwards it to an address where nothing listens.

- `remote.portsAttributes` ignores each host port, so VS Code doesn't forward it when a program prints it.
- `remote.forwardOnOpen` is `false`, so following a link in the terminal or the debug console opens the address as written.

The settings in your `weka.json` win.
These two override your VS Code user settings, so change them in `weka.json`.

With `forwardOnOpen` off, `localhost:<container port>` also opens as written.
So it no longer works for a port in `ports`, which VS Code would otherwise open on its host port.
Use the host port in links, `localhost:$WEKA_HOST_PORT_<NAME>`.

A port that isn't in `ports` opens only when VS Code already forwards it to the same number on your machine.
If VS Code forwarded it to another number, the link can reach another worktree's server, or nothing.
Add such a port to `ports`, and use its host port in links.
To keep container port links instead, set `remote.forwardOnOpen` to `true` in `weka.json`, but then host port links open a dead address.

A container with `ports` that an older Weka made is out of date, so `weka up` recreates it, and asks first if it's running.

Programs that open the browser themselves, through `$BROWSER`, still go to the dead address, because VS Code has no setting for that.
Open the address yourself instead.

### VS Code colours

`weka up` adds the worktree's [colour](commands.md#colours-and-title) to `customizations.vscode.settings["workbench.colorCustomizations"]`, for the title bar, the activity bar and the status bar.
It keeps your other customizations.

The colours in your `weka.json` win.
When you set the background or a text colour of one of these areas, also in a `[Theme]` block, Weka leaves that area to you:

```jsonc
"customizations": {
  "vscode": {
    "settings": {
      "workbench.colorCustomizations": {
        // Weka doesn't colour the status bar.
        "statusBar.background": "#222222",
      },
    },
  },
},
```

The active and inactive title bar are separate areas, and so is the status bar while debugging.

VS Code puts these settings above your user settings and below the repository's `.vscode/settings.json`.
Weka doesn't read either, so if you set a background in `.vscode/settings.json`, set its text colour there too.

## JSON Schema

`$schema` points at `.weka/schema.json`, a copy of the schema that `weka init` writes and `weka up` and `weka new` keep current.
Add `.weka/` to `.gitignore`.
A fresh clone has no copy until you run `weka up` or `weka new`.

In a Node.js project that depends on Weka, you can use `@dalyisaac/weka/schema.json` instead.

In the `devcontainer` section, editors complete and check `customizations.vscode`: `extensions`, `settings`, `devPort` and `mcp`.

The schema and Weka differ in two ways:

- The schema checks every dev container property, so an editor may flag something that Weka passes on to the dev container CLI.
- Only Weka reports two names for the same port number.

## Editor and GitHub settings

`weka init` also makes editors and GitHub treat `weka.json` as JSON with comments.
It adds to these files, and keeps what is already there:

- `.vscode/settings.json`: a `files.associations` entry for `weka.json` and `*.weka.json`.
- `.gitattributes`: `weka.json linguist-language=JSON-with-Comments`.
