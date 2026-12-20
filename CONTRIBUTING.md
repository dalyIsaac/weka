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

Maintainers only. Releases are made by the [Release workflow](.github/workflows/release.yml), which you start by hand:

1. In the Actions tab, open **Release**, choose **Run workflow** on `main`, and pick a bump (`patch`, `minor`, `major`, a `pre*` bump, or an explicit `x.y.z`). Tick **Dry run** first if you want to check it without publishing.
2. The workflow runs [`scripts/release.mts`](scripts/release.mts). It runs the checks and bumps the version, then commits and tags `vX.Y.Z` and pushes the commit and tag in one atomic push. Finally it stages the new version on npm and creates a GitHub release with generated notes.
3. On npmjs.com, open the package's staged versions and approve the new one with 2FA. Only then does it go live on npm. Versions staged by the workflow include provenance.

To run the same script locally (you need to be logged in to npm and `gh`):

```sh
npm run release -- patch --dry-run
```
