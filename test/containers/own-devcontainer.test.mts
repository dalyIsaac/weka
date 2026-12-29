/**
 * Weka's own dev container, from this checkout's `weka.json` and
 * `.devcontainer/`, with its inner Docker engine. It runs only with
 * WEKA_REAL_CONTAINERS=1 (see CONTRIBUTING.md). `weka rm` removes what it made.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { LABEL_REPO } from "../../src/devcontainer-config.mts";
import { exec } from "../../src/exec.mts";
import { shortHash } from "../../src/names.mts";
import { canonicalPath } from "../../src/paths.mts";
import {
  DIST_CLI,
  REPO_ROOT,
  ensureBuilt,
  makeTempDir,
  removeDir,
} from "../e2e/helpers.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import { createRepoTemplate } from "../support/repo-template.mts";

const ENABLED = process.env["WEKA_REAL_CONTAINERS"] === "1";
const SKIP_REASON =
  "needs a real container engine; set WEKA_REAL_CONTAINERS=1 to run";

/** Waits for the engine that the container's main process starts. */
const WAIT_FOR_ENGINE =
  "for i in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done; docker info";

function git(cwd: string, ...args: string[]): void {
  const result = exec("git", args, { cwd, env: isolatedGitEnv() });
  assert.ok(result.ok, `git ${args.join(" ")}: ${result.stderr}`);
}

/** Copies this checkout's tracked files, as they are now, into `dest`. */
function copyCheckout(dest: string): void {
  const list = exec("git", ["ls-files", "-z"], { cwd: REPO_ROOT });
  assert.ok(list.ok, list.stderr);
  for (const file of list.stdout.split("\0").filter(Boolean)) {
    // A file that is deleted but not staged is still listed.
    const source = join(REPO_ROOT, file);
    if (existsSync(source)) cpSync(source, join(dest, file));
  }
}

describe(
  "weka's own dev container",
  { skip: ENABLED ? false : SKIP_REASON, timeout: 900_000 },
  () => {
    const slug = `it-${randomBytes(6).toString("hex")}`;
    let dir: string | undefined;
    let clone: string | undefined;

    const weka = (cwd: string, ...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [DIST_CLI, ...args],
        {
          cwd,
          env: { ...isolatedGitEnv(), WEKA_STATE_DIR: join(dir!, "state") },
          encoding: "utf8",
          timeout: 600_000,
        },
      );
      return { status, stdout, stderr };
    };

    const containers = (): string[] => {
      const label = `label=${LABEL_REPO}=${shortHash(canonicalPath(clone!))}`;
      const list = exec("docker", ["ps", "-aq", "--filter", label]);
      return list.stdout.split(/\r?\n/).filter(Boolean);
    };

    /** What the containers printed, to explain a failure. */
    const logs = (): string => {
      return containers()
        .map((id) => {
          const { stdout, stderr } = exec("docker", ["logs", id]);
          return `docker logs ${id}:\n${stdout}${stderr}`;
        })
        .join("\n");
    };

    after(() => {
      if (dir === undefined) return;
      const rm = clone && weka(clone, "rm", slug, "--yes", "--force");
      removeDir(dir);
      if (rm) assert.equal(rm.status, 0, rm.stderr);
    });

    it("runs a container in its Docker engine, also after it was killed", () => {
      // A missing engine fails the test here; it never skips it.
      assert.ok(exec("docker", ["info"]).ok, "docker info");
      ensureBuilt();
      dir = makeTempDir("weka-real-");
      const template = createRepoTemplate();
      const primary = template.cloneTemplate(dir).clone;
      clone = primary;
      template.dispose();
      copyCheckout(primary);
      git(primary, "add", "-A");
      git(primary, "commit", "-q", "-m", "Copy of weka");
      const worktree = join(`${primary}.worktrees`, slug);
      git(primary, "worktree", "add", "-q", "-b", slug, worktree);

      const upAndRun = (): void => {
        const up = weka(worktree, "up");
        assert.equal(up.status, 0, `${up.stderr}\n${logs()}`);
        const script = `set -e; ${WAIT_FOR_ENGINE}; docker run --rm hello-world`;
        const run = weka(worktree, "exec", "--", "sh", "-c", script);
        assert.equal(run.status, 0, `${run.stderr}\n${logs()}`);
        assert.match(run.stdout, /Hello from Docker!/);
      };

      upAndRun();
      // As when the machine shuts down: the engine can't remove its PID files.
      const killed = exec("docker", ["kill", ...containers()]);
      assert.ok(killed.ok, killed.stderr);
      upAndRun();
    });
  },
);
