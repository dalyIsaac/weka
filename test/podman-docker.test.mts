/** The `docker` script of CI's Podman jobs, with a fake `podman`. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import {
  REPO_ROOT,
  makeTempDir,
  readText,
  removeDir,
  writeText,
} from "./e2e/helpers.mts";

const SCRIPT = join(REPO_ROOT, "scripts", "podman-docker.sh");

/** Runs the script, where `podman` is a shell script with these lines. */
function run(t: TestContext, podman: string, seconds: number) {
  const dir = makeTempDir("weka-podman-docker-");
  t.after(() => removeDir(dir));
  writeText(join(dir, "podman"), `#!/bin/sh\n${podman}\n`);
  chmodSync(join(dir, "podman"), 0o755);
  const log = join(dir, "hung.log");
  writeText(log, "");
  const result = spawnSync("bash", [SCRIPT, "ps", "--all"], {
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env["PATH"]}`,
      WEKA_HANG_SECONDS: String(seconds),
      WEKA_HANG_LOG: log,
    },
    input: "from stdin",
    encoding: "utf8",
    timeout: 60_000,
  });
  return { ...result, log: readText(log) };
}

describe(
  "the docker script of CI's Podman jobs",
  { skip: process.platform === "linux" ? false : "CI only runs it on Linux" },
  () => {
    it("passes on the arguments, streams and status", (t) => {
      const { status, stdout, log } = run(t, 'echo "$@"; cat; exit 3', 60);
      assert.equal(status, 3);
      assert.equal(stdout, "ps --all\nfrom stdin");
      assert.equal(log, "");
    });

    it("ends a command that hangs, and what it started, and logs it", (t) => {
      // The `sleep` holds the caller's pipes, so this ends only if it dies too.
      // Where `sh` is bash, it ignores SIGQUIT, so exit with the status of `sleep`.
      const { status, signal, error, log } = run(t, "sleep 600; exit", 1);
      assert.equal(error, undefined);
      assert.ok(status !== 0 || signal !== null);
      assert.match(log, /^docker ps --all: still running after 1 seconds/);
      assert.match(log, /sleep 600/);
    });
  },
);
