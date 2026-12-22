# weka.json

`weka.json` configures weka for a repository.
It lives at the repository root and is JSONC: comments and trailing commas are allowed.
A UTF-8 byte order mark is accepted.

weka looks for it in the current directory, then each parent directory up to the git repository root.
It never looks outside the repository.

`weka init` creates it.
Commit it with the rest of the repository.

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

Unknown keys are rejected (after the [minimum version](#minimum-version) check).
The key `__proto__` is also rejected.
An unreadable `weka.json` is reported as an error.

| Key               | Required | Type             | Meaning                                                                                                                       |
| ----------------- | -------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `$schema`         | No       | string           | The JSON Schema for the file. `weka init` sets it to `./.weka/schema.json`.                                                   |
| `minimumVersion`  | Yes      | semver (`x.y.z`) | The oldest weka that may run in this repository. See [Minimum version](#minimum-version).                                     |
| `worktreesFolder` | No       | string           | The folder that holds the worktrees, relative to the repository root. Must not be empty.                                      |
| `defaultBranch`   | No       | string           | The branch new worktrees start from, and that prune compares with. See [Default branch](#default-branch).                     |
| `ports`           | No       | object           | Named ports the dev container listens on. See [Ports](#ports).                                                                |
| `updateCheck`     | No       | object           | How often weka checks the primary clone for updates. See [Update check](#update-check).                                       |
| `devcontainer`    | No       | object           | A `devcontainer.json` object. weka generates each worktree's dev container config from it. See [devcontainer](#devcontainer). |

### Minimum version

`minimumVersion` is the oldest weka version that may work in the repository.

Every command except `weka init` checks it first, when it finds a `weka.json`.
The check runs before the rest of the file is validated, so a `weka.json` that needs a newer weka gets the upgrade message even if it has keys this weka doesn't know.
`--help` and `--version` don't check it.
If the running weka is older than `minimumVersion`, the command refuses to run.
It prints the required version and the upgrade command:

```sh
npm install --global @dalyisaac/weka@latest
```

Versions are compared as semver.
Numbers compare as numbers, so `0.10.0` is newer than `0.9.0`.

### Ports

`ports` maps a name to a container port:

```jsonc
"ports": {
  "web": 3000,
  "api-server": 8080,
},
```

- Names are lowercase kebab-case: start with a letter, then letters, digits and single hyphens (for example `web`, `api-server`).
- Each port is 1 to 65535.
- A port number can have only one name.
  `"web": 3000, "site": 3000` is an error.
- Ports are declared only here.
  Don't declare them anywhere else.

For each port, `weka up` reserves a host port for each worktree.
The host port stays the same for that worktree.
See [weka up](commands.md#ports) for how it is kept.
Inside the container it sets two variables.
The name is upper-cased and hyphens become underscores:

| Name         | Variable                    | Value                         |
| ------------ | --------------------------- | ----------------------------- |
| `web`        | `WEKA_PORT_WEB`             | The container port (`3000`)   |
| `web`        | `WEKA_HOST_PORT_WEB`        | The host port reserved for it |
| `api-server` | `WEKA_PORT_API_SERVER`      | The container port (`8080`)   |
| `api-server` | `WEKA_HOST_PORT_API_SERVER` | The host port reserved for it |

`weka ls` doesn't show forwarded ports yet ([#29](https://github.com/dalyIsaac/weka/issues/29)).

### Default branch

`defaultBranch` names the branch that new worktrees start from, and that `weka prune` and the merged checks compare with:

```jsonc
"defaultBranch": "develop",
```

It must be a valid git branch name, such as `develop` or `release/1.x`.
It can't be empty, contain whitespace or control characters, or contain `..`, `~`, `^`, `:`, `?`, `*`, `[`, `\` or `@{`, and it can't be `HEAD`.
It can't start with `-` or `/`, end with `/` or `.`, contain `//`, or have a part that starts with `.` or ends with `.lock`.
The branch must exist locally or as `origin/<name>`.
If it doesn't, weka commands that work with worktrees fail with an error saying so.

Without `defaultBranch`, weka uses `origin/HEAD` when it is set.
Otherwise it uses `init.defaultBranch` when that branch exists, then `main`, then `master`, then the current branch.

### Update check

`updateCheck.intervalMinutes` (an integer of 1 or more, default 1440) is the minimum time between checks of the primary clone against its remote:

```jsonc
"updateCheck": {
  "intervalMinutes": 1440,
},
```

Every command except `weka init`, `weka setup` and `--help` runs the check, at most once per interval.
The time of the last check is kept in `.weka/last-update-check` in the primary clone.

The check fetches origin's default branch.
It fast-forwards the clone only when the clone is behind with no local commits, has no uncommitted changes to tracked files, and is on the default branch.
Otherwise it warns and leaves the clone alone.
It never discards commits, and it is skipped silently when offline or when there is no `origin`.

### devcontainer

`devcontainer` is an ordinary `devcontainer.json` object.
Put the same properties here that you would put in a `devcontainer.json` file.

`weka up` writes `.devcontainer/devcontainer.json` in each worktree from this section.
Don't edit the generated file by hand.
It is regenerated, and your changes are lost.

`initializeCommand` runs twice on each `weka up`, once by weka and once by the dev container CLI.
See [initializeCommand](commands.md#initializecommand).

The section rejects properties that weka owns or doesn't support:

| Property                                                                                                                                                                                                                                                              | Why it is rejected                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `features`, `overrideFeatureInstallOrder`                                                                                                                                                                                                                             | Dev container features aren't supported.                                                                                                                                             |
| `forwardPorts`, `portsAttributes`, `otherPortsAttributes`, `appPort`                                                                                                                                                                                                  | Use the top-level `ports` section instead.                                                                                                                                           |
| `name`                                                                                                                                                                                                                                                                | weka names each worktree's container.                                                                                                                                                |
| `workspaceMount`                                                                                                                                                                                                                                                      | weka mounts each worktree, and the git directory it needs.                                                                                                                           |
| `runArgs` entries that set the name, publish ports, set weka's labels or set weka's port variables: `--name`, `-p`, `-P`, `-dp8080:80`, `--publish`, `--publish-all`, `--label weka.repo` (or `weka.worktree`, `weka.config`, or `-l`), `-e WEKA_PORT_*` (or `--env`) | weka names each container, publishes ports from `ports`, sets its own labels, and sets the port variables from `ports`. Boolean short flags such as `-it` or `-d` are still allowed. |
| `containerEnv` keys `WEKA_PORT_*` and `WEKA_HOST_PORT_*`                                                                                                                                                                                                              | weka sets them from the top-level `ports` section.                                                                                                                                   |

These rules are checked when `weka.json` is read, and the JSON Schema rejects them too, so editors flag them.
`weka up` also rejects a Compose service that declares `ports`.
Use the top-level `ports` section instead.

`weka.config` is the label weka uses to detect config changes, so it can't be set in `runArgs`.

The two checks differ in strictness.
At runtime weka enforces only the rows above, and the Compose `ports` check.
The JSON Schema is stricter: it validates the full dev container shape, so an editor may flag something weka accepts. `weka up` passes the section to the dev container CLI, which does its own validation.

## JSON Schema

weka publishes a JSON Schema for `weka.json`.
It is generated from the same config definitions that weka uses to validate the file.
The `devcontainer` section uses the official dev container schema, pinned to a fixed version and bundled, so it works offline.

- In a Node project: `@dalyisaac/weka/schema.json`.

`weka init` writes a copy of the schema to `.weka/schema.json` in the repository, and `$schema` points at that copy.
Don't commit the copy: add `.weka/` to `.gitignore` (`weka init` reminds you).
A fresh clone has no copy until `weka up` or `weka new` writes it, and until then editors can't find the schema.

`weka up` and `weka new` refresh the copy to match the running weka.
If the copy is already current, nothing changes.

Editors don't check a rule that the schema can't express, so weka checks it and reports an error: two names can't refer to the same port number.

## Editor and GitHub settings

`weka init` writes the schema copy and these settings first, and `weka.json` last.
It refuses to run when `<repository root>/weka.json` already exists, or when the current directory isn't inside a git repository.
If `.vscode/settings.json` is malformed (syntax errors, or a root that isn't an object), init leaves it untouched and prints a warning.
A `.gitattributes` failure is handled the same way.
Init still exits 0.

The settings make the file JSON with comments everywhere it is viewed:

- `.vscode/settings.json` gets a `files.associations` entry that maps `weka.json` and `*.weka.json` to `jsonc`.
  Existing settings and comments are kept.
- `.gitattributes` gets `weka.json linguist-language=JSON-with-Comments`, so GitHub highlights it as JSON with comments.

## Generated dev container config

`weka up` writes each worktree's `.devcontainer/devcontainer.json`, generated from `devcontainer`.
For a Compose config, it also writes `.devcontainer/weka.compose.override.yml`.
`weka up` refuses to run when either file is committed to git.
Add both generated files to `.gitignore` in the repository.
`weka init` prints a reminder to do this, unless a `.devcontainer/devcontainer.json` already exists (then it warns about the collision instead).

If `.devcontainer/devcontainer.json` or `.devcontainer.json` is already committed, `weka init` warns about the collision.
Move its contents into the `devcontainer` section of `weka.json`, then delete the file.
