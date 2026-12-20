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

1. On an up-to-date `main`, run `npm run release -- patch` (or `minor`, `major`, `x.y.z`; add `--dry-run` to check first). This opens a version bump PR.
2. Merge it. The [Release workflow](.github/workflows/release.yml) tags the version, stages it on npm and creates a GitHub release.
3. Approve the staged version on npmjs.com.

If the workflow fails, re-run it from the Actions tab. Versions that already have a GitHub release are skipped.
