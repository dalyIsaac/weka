# Contributing to Weka

Thanks for helping out.
Bug reports and feature requests go in [GitHub issues](https://github.com/dalyIsaac/weka/issues).
For anything larger than a small fix, open an issue to discuss it before you send a pull request.

## Setup

You need Node.js 22.18.0 or later.
That is the first LTS release that runs TypeScript (`.mts`) files directly, and it is also the oldest version Weka supports.

```sh
git clone https://github.com/dalyIsaac/weka.git
cd weka
npm install
```

On Linux, `npm install` compiles [node-pty](https://github.com/microsoft/node-pty), which the prompt tests use.
It is installed as `test-pty`, so that the dev container CLI in a checkout doesn't use it, just as in an installed Weka.
That needs Python, `make` and a C++ compiler.

### Run your local Weka

A setup script makes `weka` run this checkout's source, in the current shell only:

| Shell                                      | Command                                |
| ------------------------------------------ | -------------------------------------- |
| PowerShell 7 or Windows PowerShell 5.1     | `./scripts/setup-local-weka.ps1`       |
| bash (Git Bash on Windows included) or zsh | `source scripts/setup-local-weka.sh`   |
| fish                                       | `source scripts/setup-local-weka.fish` |

Then run `weka` from any folder, in any repository.
Your edits to `src/` apply the next time you run it, with no build.
`weka about` shows which checkout it runs from.

The script runs `npm ci` first when `node_modules` is missing or older than `package-lock.json`.
Each worktree has its own copy of the scripts, so to switch to another worktree's Weka, run the script there.
To go back to the installed Weka, open a new shell.

### In a dev container

Weka has a dev container of its own, set up by `weka.json` and `.devcontainer/`.
It has Node.js 24 and its own Docker engine, so every test runs in it, including the [real-container tests](#dev-container-tests).
It also has Claude Code, so `weka claude my-branch` works, and GitHub CLI, which uses [your GitHub login](docs/github.md).

You need Docker or rootless Podman on your machine.
With Podman, see [what Weka needs](docs/commands.md#podman).
[Set up your local Weka](#run-your-local-weka), then create a worktree and open a shell in its dev container:

```sh
weka new my-branch
weka shell my-branch
```

`weka code my-branch` opens it in VS Code.
Inside the container, `weka` already runs the worktree's own source, so you don't need a setup script.
Commands that manage worktrees, such as `weka ls`, don't work there, so run those on your machine.

`npm ci` runs each time the container starts.
After you change `package-lock.json` while it is running, run `npm ci` in it yourself.

`node_modules` is a volume, so the container's packages stay apart from your machine's.
`weka rm` deletes it, together with the images and containers of the inner Docker engine.
The container is privileged, which running a Docker engine inside it requires.
It can connect to any host, because `weka.json` turns the [network allowlist](docs/network.md) off.
Code in a privileged container could turn the allowlist off itself.

## Development

Source files are TypeScript ES modules (`.mts`).
Node runs them directly by stripping the types, so you don't need a build step during development.
Because of that, source code may only use [erasable TypeScript syntax](https://nodejs.org/api/typescript.html#type-stripping): no `enum`, no `namespace` and no parameter properties.
The `erasableSyntaxOnly` compiler option enforces this.

| Command                 | What it does                                                            |
| ----------------------- | ----------------------------------------------------------------------- |
| `npm start -- ...`      | Run the CLI from source                                                 |
| `npm test`              | Build, then run all tests (unit, Hegel and end-to-end) with `node:test` |
| `npm run test:e2e`      | Run only the end-to-end tests. They rebuild `dist/` when it is stale    |
| `npm run test:coverage` | Run all tests with coverage of `src/`; writes `coverage/lcov.info`      |
| `npm run test:shells`   | Run the shell completion tests in Docker (see below)                    |
| `npm run typecheck`     | Type-check with `tsc`                                                   |
| `npm run lint`          | Lint with oxlint and check formatting with oxfmt                        |
| `npm run format`        | Format all files with oxfmt                                             |
| `npm run fallow`        | Fail on dead code, import cycles, duplicate code and complex functions  |
| `npm run build`         | Compile to `dist/` (runs automatically on pack)                         |
| `npm run schema`        | Regenerate `schema.json` from `src/config.mts` and `schemas/`           |
| `npm run schema:check`  | Fail if `schema.json` is out of date                                    |
| `npm run pins:check`    | Fail if a dependency in `package.json` has no exact version             |

CI runs the type check, the linter, the schema check, the pin check, fallow and the tests on every pull request.
A separate job runs the tests with coverage, shows the table in the job summary and uploads `coverage/lcov.info` as an artifact.
The tests run on Linux, macOS and Windows, on both Node 22.18.0 and the current LTS.

The npm scripts run `node --test` through `scripts/run-tests.mts`, which gives each run one temporary folder, `weka-run-…`, and removes it afterwards.
A run that is killed leaves its folder for the next run to remove.
If you run `node --test` yourself, folders of the dev container CLI, and of tests that you stop, stay in your temporary folder.

### `wk`

In the [dev container](#in-a-dev-container), `wk` runs the usual tasks, from any folder of the worktree:

| Command                      | What it does                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `wk check`                   | Run the type check, linter, schema check, pin check and fallow, and list what failed |
| `wk check --fix`             | First update `schema.json`, and fix lint and format problems                         |
| `wk test`                    | The same as `npm test`                                                               |
| `wk test <suite>`            | Build, then run `unit`, `e2e`, `containers` or `shells`                              |
| `wk test e2e -- --test-only` | Pass options on to `node --test`                                                     |

`wk test containers` and `wk test shells` set the variable that those tests need.
On your machine, use `node scripts/wk.mts` instead.

`wk` is a [custom CLI](docs/custom-clis.md), in `scripts/wk.mts`, which `cli` in `weka.json` adds to the container.
CI runs the npm scripts themselves.

## Dependencies

Every dependency in `package.json` is pinned to an exact version, and `package-lock.json` is committed.
`npm install <package>` saves the exact version, because `.npmrc` sets `save-exact`.
`npm run pins:check` fails when a version is a range, a tag or a URL.

`.npmrc` also sets `min-release-age`, so npm 11.10 or later only picks releases that are at least 7 days old.
Older npm versions ignore the setting, so check the release date yourself.

GitHub Actions are pinned to a full commit SHA, with the version in a comment.

Dependabot opens one pull request a week for npm packages and one for GitHub Actions, major versions included.
It also waits until a release is 7 days old.
Security updates don't wait, and get their own pull requests.
`@types/node` stays on the major version of the oldest Node.js that Weka supports, so update it by hand when that changes.

[Renovate](https://docs.renovatebot.com) updates what Dependabot can't, with the settings in `.github/renovate.json5`:

- The base image in `.devcontainer/Dockerfile`.
- Docker Compose and Podman, which `.github/workflows/ci.yml` downloads, with their SHA-256 hashes.

It opens a pull request for each one, once a week, and also waits until a release is 7 days old.
It keeps the base image on the same versions of Node.js and Debian, so change those by hand.
To download another tool in `ci.yml`, put its full version in a GitHub release URL, and its hash in double quotes within the next four lines, or Renovate doesn't find it.
The WSL job also downloads Node.js, VS Code and the Dev Containers extension, and the VS Code terminal job VS Code, which Renovate doesn't find, so update those by hand.
Renovate's Dependency Dashboard issue lists what it finds, and any lookups that failed.

CI runs on Dependabot's pull requests with a read-only token and no secrets, so they can't publish.
Merging one, or one of Renovate's, doesn't release Weka either, because the Release workflow only publishes when the version in `package.json` changes.

## Dead code and complexity

[fallow](https://fallow.tools/docs/) (`npm run fallow`) fails on:

- unused files, exports and dependencies, where use by a test alone doesn't count
- import cycles
- duplicate code outside the tests
- functions with a cyclomatic complexity above 20 or a cognitive complexity above 15

Fix a finding when you can.
Otherwise, add an exception with a reason to `.fallowrc.jsonc`.

What `src/common.mts` and `src/index.mts` export is public, and other people's CLIs may use it even when weka doesn't.
Mark each `export` there with `@public`, or fallow reports it when nothing in weka uses it:

```ts
/** @public */
export { slugify } from "./names.mts";
```

Don't use the tag in other files, because nothing outside weka can import from them.

fallow also lists large functions, but they don't fail the check.

## Testing

Weka has two kinds of tests, and you should prefer them over example-based unit tests.
Pick the one that matches what you are checking.
Write a plain unit test only for a narrow case that neither can express, such as one exact message or one regression with a fixed input.

### Hegel property tests

Write a [Hegel](https://hegel.dev/typescript) property test when the rule should hold for many inputs.
Hegel generates many values and reports the smallest one that breaks the rule.
Good candidates:

- Invariants, such as version comparison (for any pair of versions, the command refuses exactly when Weka is older).
- Argument parsing (arbitrary arguments never make the CLI throw).
- Schema against validator (both accept and reject the same values).
- Idempotence (a second run changes nothing).

Example:

```ts
import { it } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import assert from "node:assert/strict";

it("reversing an array twice gives the original array", () =>
  hegel.test((tc) => {
    const xs = tc.draw(gs.arrays(gs.integers()));
    assert.deepEqual([...xs].reverse().reverse(), xs);
  }));
```

`hegel.test(...)` throws when the property fails, so it runs inside an ordinary `it(...)`.

Shared generators (semver versions, branch names, `weka.json` configs) live in `test/support/`.
Add a generator there when a second test needs it, so tests don't copy it.

Hegel ships native binaries for Linux x64 and arm64, macOS arm64, and Windows x64 and arm64.
Intel Macs are not supported.

#### Replaying a failure

When a Hegel test fails, it prints the smallest failing example, then a line like this:

```text
To reproduce this failure, replay it with the Hegel builder:
    .reproduceFailure("AXicY2BgYGQAAAAJAAI")
```

To replay it, change the test from `hegel.test(fn)` to the builder form, and add the blob:

```ts
new hegel.Hegel((tc) => {
  // the same property body
})
  .reproduceFailure("AXicY2BgYGQAAAAJAAI")
  .runSync();
```

Run the test again.
It fails with the same example.
Fix the bug, then put back the `hegel.test(...)` call.
Don't commit the builder form.

#### Changing the weka.json format

Keys, types and rules for `weka.json` are defined in `src/config.mts`.
After you change them, run `npm run schema` to regenerate `schema.json`, and commit the result.
CI runs `npm run schema:check` and fails when `schema.json` is stale.

### End-to-end tests

Write an end-to-end test when the behaviour depends on the built CLI, its files, or the package.
Use them for `weka init` and the schema copy, and for packaging (`exports`, `files`).

An end-to-end test:

1. Copies `test/fixtures/repo` into a new temporary directory.
2. Runs `git init` there.
3. Runs the built `dist/cli.mjs` as a user would.

Never modify the fixture.
Each test works in its own copy.

The packaging test (`test/e2e/pack.test.mts`) installs the packed tarball with npm, so it needs the npm registry.
It skips itself, and says so in the output, when the registry is unreachable.
In CI, a test that would skip fails instead, with the reason in its message.

### Dev container tests

Weka needs Docker or Podman.
Tests use a fake `docker`, `devcontainer` and `code` on `PATH` (`makeFakeDocker()` in `test/support/fake-docker.mts`), so they run everywhere without Docker and never open VS Code.
The fake also covers Compose, image builds, images, volumes and networks.
`WEKA_FAKE_DOCKER_DOWN=1` makes the engine look stopped.
`WEKA_FAKE_IMAGE_VERSION` simulates a newer base image, so a test can check what `--rebuild` pulls.
`WEKA_FAKE_FAIL=<tool>:<first arg>` makes one command fail.
For Compose, image, container, volume and network commands, the first argument is two words, as in `WEKA_FAKE_FAIL=docker:compose build`.
`WEKA_FAKE_NO_LOGIN=1` makes it look as if nobody has logged in to Claude Code in a container.
`docker cp` copies to `copied/` in the fake's data folder, and `docker exec` runs nothing.
`WEKA_FAKE_EXEC` is JSON that sets what `devcontainer exec` prints and its exit code.

Weka runs the dev container CLI that is installed with it, not one on `PATH`.
`WEKA_DEVCONTAINER_CLI` replaces it with another script, which is how the tests use the fake.

Tests must run `docker` through `src/exec.mts`.
Every end-to-end test gets a temporary `WEKA_STATE_DIR`, so your own port registry is never touched.

Real-container tests are in `test/containers/`.
They run `weka up`, `down`, `rm`, `exec`, `shell`, harnesses, commit signing and the network allowlist against the real `docker` and `devcontainer`, with an image, a Dockerfile and a Compose config.
One also runs a [custom CLI](docs/custom-clis.md) in its container, and needs the npm registry to install weka there.
They run only when `WEKA_REAL_CONTAINERS=1`, and skip otherwise.
With the variable set, a missing engine fails them.
`npm run test:containers` runs one file at a time, because Podman can lose a port or an image layer when many tests create and remove things at once.
CI runs them on Linux only, in one job with Docker and one for each supported version of Podman.
Another job runs Podman on Windows, with a rootless and a rootful machine, and only checks that a container's user can write to the worktree, a volume and the git config.

To run them locally, you need a running container engine.
With Podman, see [what Weka needs](docs/commands.md#podman), and allow the tests' registry in `~/.config/containers/registries.conf`:

```toml
[[registry]]
location = "127.0.0.1"
insecure = true
```

```sh
npm run build
WEKA_REAL_CONTAINERS=1 npm run test:containers
```

In PowerShell, set `$env:WEKA_REAL_CONTAINERS = "1"` first.
The tests pull `mcr.microsoft.com/devcontainers/base:ubuntu`, `node:22-bookworm` and `registry:2` when they are missing.
The `--rebuild` test runs a registry on a loopback address, so that it can publish a newer base image.
They remove the containers, networks, volumes and images that they create, but keep those three images and the build cache.

### VS Code terminal tests

`test/vscode/` types commands into real VS Code terminals, and checks what VS Code's shell integration saw, and that the worktree's name is before the prompts.
It needs Linux with bash, zsh and fish, and VS Code.
To run it, set `WEKA_VSCODE` to VS Code's `code` binary, not the script in `bin/`:

```sh
WEKA_VSCODE=/path/to/VSCode-linux-x64/code xvfb-run -a npm run test:vscode
```

Without `xvfb-run`, it opens a VS Code window and replaces what is on your clipboard.

### WSL tests

`test/wsl/` runs `weka up` and `weka up --code` on Weka's own dev container, from WSL, with VS Code on Windows.
CI sets up the distro with `scripts/wsl-ci-setup.sh`.

To run it, use `WEKA_WSL_TESTS=1 npm run test:wsl` in a WSL distro where `weka code` works with a container engine.
It opens a VS Code window.
In VS Code's settings on Windows, `dev.containers.executeInWSL` must be on for that distro, `task.allowAutomaticTasks` on, and workspace trust off.

### Shell completion tests

`weka completion <shell>` prints a script from `completions/`.
The scripts call the hidden `weka __complete <words...>`, which prints one candidate per line.
They also define the `weka` function for `weka cd`, which gets the folder from the hidden `weka __cd [<name>]`.
PowerShell's function is in `powershell/weka.ps1`, because `weka setup` installs it too.
The scripts are also the templates for [custom CLIs](docs/custom-clis.md#tab-completion).
For those, Weka leaves out what is between `# <weka-only>` and `# </weka-only>`, and replaces the name `weka`.
A branch name can hold shell syntax such as `$(command)`, so a script must never evaluate a candidate or a typed word.

Tests in `test/shells/` run each shell in a terminal, in a Docker container, with weka installed from its package.
They type a line, press Tab and Enter, and check the arguments that weka gets, or the folder that `weka cd` leads to.
They cover bash 5.2 and 3.2, zsh, fish 4 and 3, and PowerShell 7.
They also run the [setup scripts](#run-your-local-weka) in each of those shells.
`test/e2e/completion.test.mts` and `test/e2e/setup-local-weka.test.mts` also try the shells installed on your machine, including Windows PowerShell 5.1.

The container tests run only when `WEKA_SHELL_TESTS=1`, and skip otherwise.
With the variable set, a missing Docker fails them.
CI runs them in a separate job on Linux only.

```sh
WEKA_SHELL_TESTS=1 npm run test:shells
```

In PowerShell, set `$env:WEKA_SHELL_TESTS = "1"` first.
The first run downloads the base images and the shells.
The tests remove the containers and images that they create, but keep the base images and the build cache.

## Pull requests

- Keep each pull request focused on a single change.
- Add or update tests for any change in behaviour.
- Make sure `npm run typecheck`, `npm run lint`, `npm run schema:check`, `npm run pins:check`, `npm run fallow` and `npm test` pass.

## Releasing

1. On an up-to-date `main`, run `npm run release -- patch` (or `minor`, `major`, `x.y.z`; add `--dry-run` to check first).
   This opens a version bump PR.
   The PR also updates `schema.json`, so its `$id` matches the new version, and sets `minimumVersion` in `weka.json` to the new version.
2. Merge it.
   The [Release workflow](.github/workflows/release.yml) tags the version, stages it on npm and creates a GitHub release.
3. Approve the staged version on npmjs.com.

If the workflow fails, re-run it from the Actions tab.
Versions that already have a GitHub release are skipped.
