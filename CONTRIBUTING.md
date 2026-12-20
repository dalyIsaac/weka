# Contributing to weka

Thanks for helping out. Bug reports and feature requests go in [GitHub issues](https://github.com/dalyIsaac/weka/issues). For anything larger than a small fix, open an issue to discuss it before you send a pull request.

## Setup

You need Node.js 22.18.0 or later. That is the first LTS release that runs TypeScript (`.mts`) files directly, and it is also the oldest version weka supports.

```sh
git clone https://github.com/dalyIsaac/weka.git
cd weka
npm install
```

## Development

Source files are TypeScript ES modules (`.mts`). Node runs them directly by stripping the types, so you don't need a build step during development. Because of that, source code may only use [erasable TypeScript syntax](https://nodejs.org/api/typescript.html#type-stripping): no `enum`, no `namespace` and no parameter properties. The `erasableSyntaxOnly` compiler option enforces this.

| Command             | What it does                                     |
| ------------------- | ------------------------------------------------ |
| `npm start -- ...`  | Run the CLI from source                          |
| `npm test`          | Run the tests with `node:test`                   |
| `npm run typecheck` | Type-check with `tsc`                            |
| `npm run lint`      | Lint with oxlint and check formatting (Prettier) |
| `npm run format`    | Format all files with Prettier                   |
| `npm run build`     | Compile to `dist/` (runs automatically on pack)  |

CI runs the type check, the linter and the tests on every pull request. The tests run on Linux, macOS and Windows, on both Node 22.18.0 and the current LTS.

## Pull requests

- Keep each pull request focused on a single change.
- Add or update tests for any change in behaviour.
- Make sure `npm run typecheck`, `npm run lint` and `npm test` pass.

## Releasing

Maintainers only. `main` only accepts signed commits made through pull requests, so a release starts as a version bump PR:

1. On an up-to-date `main`, run `npm run release -- <bump>`, where `<bump>` is `patch`, `minor`, `major`, a `pre*` bump, or an explicit `x.y.z`. Add `--dry-run` first to check the release without pushing anything. The script runs the checks, bumps the version, commits it to a `release/vX.Y.Z` branch (signed with your key) and opens a pull request.
2. Merge the pull request once CI passes. That runs the [Release workflow](.github/workflows/release.yml), which tags `vX.Y.Z`, stages the package on npm with provenance and creates a GitHub release with generated notes.
3. On npmjs.com, approve the staged version with 2FA. It goes live on npm only once you approve it.

If the Release workflow fails, fix the cause and start it again from the Actions tab. It skips any version that already has a GitHub release.
