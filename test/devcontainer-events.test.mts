/** The `events` command of the dev container CLI, with scripts in place of the CLI and Podman. */
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { runDevcontainer } from "../src/devcontainer-cli.mts";
import { readText } from "./e2e/helpers.mts";
import { withTempDir } from "./support/temp.mts";

/** Starts `podman` as the CLI does. */
const CLI = `
const { spawn } = require("node:child_process");
spawn("./podman", JSON.parse(process.env.ARGS), { stdio: "inherit" });
`;

/** Says whether it is remote, and otherwise prints its arguments. */
const PODMAN = `#!/bin/sh
if [ "$1" = info ]; then echo "$REMOTE"; else printf '%s\\n' "$@"; fi
`;

/** The arguments that Podman gets, when the CLI starts it with `args`. */
const started = (args: string[], remote = "false"): string[] =>
  withTempDir((dir) => {
    const script = join(dir, "cli.cjs");
    writeFileSync(script, CLI);
    writeFileSync(join(dir, "podman"), PODMAN);
    chmodSync(join(dir, "podman"), 0o755);
    const env = {
      ...process.env,
      REMOTE: remote,
      ARGS: JSON.stringify(args),
    };
    // runDevcontainer finds the CLI through this process's variable.
    const override = process.env["WEKA_DEVCONTAINER_CLI"];
    process.env["WEKA_DEVCONTAINER_CLI"] = script;
    try {
      const result = runDevcontainer([], { cwd: dir, env });
      assert.ok(result.ok, result.stderr);
      return result.stdout.split("\n");
    } finally {
      if (override === undefined) delete process.env["WEKA_DEVCONTAINER_CLI"];
      else process.env["WEKA_DEVCONTAINER_CLI"] = override;
    }
  });

const EVENTS = ["events", "--format", "json", "--filter", "event=start"];

describe(
  "the dev container CLI's `events` command",
  { skip: process.platform === "linux" ? false : "only changed on Linux" },
  () => {
    it("replays what Podman did since it was started", () => {
      const before = Date.now();
      const [events, flag, since, ...rest] = started(EVENTS);
      assert.deepEqual(
        [events, flag, ...rest],
        ["events", "--since", ...EVENTS.slice(1)],
      );
      const time = Date.parse(since!);
      assert.ok(time >= before && time <= Date.now(), since);
    });

    it("is left as it is for Docker", () => {
      const args = ["events", "--format", "{{json .}}"];
      assert.deepEqual(started(args), args);
    });

    it("is left as it is for a remote Podman, or one that doesn't say", () => {
      assert.deepEqual(started(EVENTS, "true"), EVENTS);
      assert.deepEqual(started(EVENTS, ""), EVENTS);
    });
  },
);

describe("the installed dev container CLI", () => {
  it("still starts `events` in the way that weka changes", () => {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve("@devcontainers/cli/package.json");
    const bundle = join(
      dirname(manifest),
      "dist/spec-node/devContainersSpecCLI.js",
    );
    assert.ok(readText(bundle).includes('"events",["--format","json"]'));
  });
});
