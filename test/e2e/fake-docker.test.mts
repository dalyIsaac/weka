import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { makeFakeDocker, type FakeDocker } from "../support/fake-docker.mts";
import { makeTempDir, removeDir, writeText } from "./helpers.mts";

/** Runs the launcher for `tool` from the fake's bin directory. */
function run(
  fake: FakeDocker,
  tool: "docker" | "devcontainer",
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): SpawnSyncReturns<string> {
  const launcher = join(
    fake.binDir,
    process.platform === "win32" ? `${tool}.cmd` : tool,
  );
  return spawnSync(launcher, args, {
    encoding: "utf8",
    shell: process.platform === "win32",
    env: options.env ?? fake.env(),
    cwd: options.cwd,
  });
}

/** A temporary workspace whose .devcontainer/devcontainer.json has the given contents. */
function workspace(config: string): string {
  const dir = makeTempDir("weka-fake-ws-");
  writeText(join(dir, ".devcontainer", "devcontainer.json"), config);
  return dir;
}

describe("fake docker and devcontainer", () => {
  it("records every call with its arguments and working directory", () => {
    const fake = makeFakeDocker();
    try {
      const cwd = makeTempDir("weka-fake-cwd-");
      const result = run(fake, "docker", ["--version"], { cwd });
      assert.equal(result.status, 0);
      assert.equal(result.stdout.trim(), "Docker version 0.0.0-fake");

      assert.deepEqual(fake.calls(), [
        { tool: "docker", args: ["--version"], cwd: realpathSync(cwd) },
      ]);
      removeDir(cwd);
    } finally {
      fake.remove();
    }
  });

  it("succeeds for docker info by default and fails when WEKA_FAKE_DOCKER_DOWN=1", () => {
    const fake = makeFakeDocker();
    try {
      assert.equal(run(fake, "docker", ["info"]).status, 0);

      const down = run(fake, "docker", ["info"], {
        env: fake.env({ ...process.env, WEKA_FAKE_DOCKER_DOWN: "1" }),
      });
      assert.equal(down.status, 1);
      assert.match(down.stderr, /Cannot connect to the Docker daemon/);
    } finally {
      fake.remove();
    }
  });

  it("creates a container with the labels from runArgs, visible to docker ps", () => {
    const fake = makeFakeDocker();
    const ws = workspace(
      [
        "{",
        "  // a comment, as devcontainer.json allows",
        '  "runArgs": ["--name", "weka-test-up", "--label", "weka.test=yes"]',
        "}",
      ].join("\n"),
    );
    try {
      const up = run(fake, "devcontainer", ["up", "--workspace-folder", ws]);
      assert.equal(up.status, 0, up.stderr);
      assert.match(up.stdout, /"outcome":"success"/);
      const idMatch = /"containerId":"([0-9a-f]+)"/.exec(up.stdout);
      assert.ok(idMatch, `no containerId in ${up.stdout}`);
      const containerId = idMatch[1];

      const ps = run(fake, "docker", [
        "ps",
        "-a",
        "--filter",
        "label=weka.test=yes",
        "--format",
        "{{.Names}}",
      ]);
      assert.equal(ps.status, 0);
      assert.equal(ps.stdout.trim(), "weka-test-up");

      assert.deepEqual(fake.state().containers, [
        {
          id: containerId,
          name: "weka-test-up",
          labels: { "weka.test": "yes" },
          running: true,
        },
      ]);
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("removes a container with docker rm -f", () => {
    const fake = makeFakeDocker();
    const ws = workspace('{"name": "weka-test-rm"}');
    try {
      assert.equal(
        run(fake, "devcontainer", ["up", "--workspace-folder", ws]).status,
        0,
      );
      assert.equal(fake.state().containers.length, 1);

      assert.equal(run(fake, "docker", ["rm", "-f", "weka-test-rm"]).status, 0);
      assert.deepEqual(fake.state().containers, []);

      const ps = run(fake, "docker", ["ps", "-a", "--format", "{{.Names}}"]);
      assert.equal(ps.stdout.trim(), "");
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("fails the call named in WEKA_FAKE_FAIL", () => {
    const fake = makeFakeDocker();
    const ws = workspace('{"name": "weka-test-fail"}');
    try {
      const failing = run(
        fake,
        "devcontainer",
        ["up", "--workspace-folder", ws],
        {
          env: fake.env({ ...process.env, WEKA_FAKE_FAIL: "devcontainer:up" }),
        },
      );
      assert.equal(failing.status, 1);
      assert.match(failing.stderr, /fake failure/);
      assert.deepEqual(fake.state().containers, []);

      // A different subcommand is unaffected by the same variable.
      assert.equal(
        run(fake, "docker", ["info"], {
          env: fake.env({ ...process.env, WEKA_FAKE_FAIL: "devcontainer:up" }),
        }).status,
        0,
      );
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });
});
