---
paths:
  - "test/**"
---

# Tests

Prefer Hegel property tests and end-to-end tests.
Write a plain example-based unit test only for a narrow case that neither can express, such as one exact message or one regression with a fixed input.

- **Hegel property test** (`@hegeldev/hegel`, inside an ordinary `node:test` `it(...)`): any rule that should hold for many inputs, including invariants, argument parsing, schema against validator, idempotence and round trips.
  Reuse or add generators in `test/support/`.
  Bad: asserting one example for something that has a rule.
- **End-to-end test** (`test/e2e/`): anything that depends on the built `dist/cli.mjs`, files on disk or the packed package.
  Copy `test/fixtures/repo` into a fresh temporary directory, run `git init` there, and never modify the fixture.
- New features come with at least one of each where both make sense.
  Say in the pull request when you used neither.
- To replay a failing Hegel test, use the `reproduceFailure` blob it prints (see [CONTRIBUTING.md](../../CONTRIBUTING.md)).
  Never commit the replay form.
- Redirect Hegel test output to a file instead of piping it, because piping can hang.
