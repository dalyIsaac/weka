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

| Key               | Required | Type             | Meaning                                                                                                          |
| ----------------- | -------- | ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `$schema`         | No       | string           | The [JSON Schema](#json-schema), for editors                                                                     |
| `minimumVersion`  | Yes      | semver (`x.y.z`) | The [oldest Weka](#minimum-version) that may run here                                                            |
| `worktreesFolder` | No       | string           | The folder for worktrees, relative to the repository root. Defaults to `<repo-name>.worktrees/` beside the clone |
| `defaultBranch`   | No       | string           | The [branch](#default-branch) that new worktrees start from                                                      |
| `ports`           | No       | object           | The [ports](#ports) that the dev container listens on                                                            |
| `updateCheck`     | No       | object           | How often Weka [checks the primary clone](#update-check) for updates                                             |
| `harnesses`       | No       | object           | The [coding agents](#harnesses) that `weka <name>` runs                                                          |
| `devcontainer`    | No       | object           | The [dev container](#devcontainer) of each worktree                                                              |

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

`weka up` also rejects a Compose service that declares `ports`.

`initializeCommand` runs [twice](commands.md#initializecommand) on each `weka up`.

## Generated dev container config

`weka up` writes each worktree's `.devcontainer/devcontainer.json` from the `devcontainer` section, and `.devcontainer/weka.compose.override.yml` for a Compose config.
Add both to `.gitignore`, and don't edit them: `weka up` overwrites them, and refuses to run when they are committed.

If you already have a `devcontainer.json`, move its contents into `weka.json` and delete it.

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

The schema and Weka differ in two ways:

- The schema checks every dev container property, so an editor may flag something that Weka passes on to the dev container CLI.
- Only Weka reports two names for the same port number.

## Editor and GitHub settings

`weka init` also makes editors and GitHub treat `weka.json` as JSON with comments.
It adds to these files, and keeps what is already there:

- `.vscode/settings.json`: a `files.associations` entry for `weka.json` and `*.weka.json`.
- `.gitattributes`: `weka.json linguist-language=JSON-with-Comments`.
