import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  addWorktree,
  branchState,
  listWorktrees,
  removeWorktree,
} from "../src/git.mts";
import { branchName } from "./support/generators.mts";
import { isolatedGitEnv } from "./support/git-env.mts";
import { withTempDir } from "./support/temp.mts";

// Each case builds real repositories, so these run few cases, and Hegel's too-slow health check is off.
const REPO_CASES = {
  testCases: 15,
  suppressHealthCheck: [hegel.HealthCheck.TooSlow],
};

// src/git.mts spawns git with process.env, so the isolated settings go there too.
// node --test runs each test file in its own process, so this doesn't leak.
Object.assign(process.env, isolatedGitEnv());

function run(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: isolatedGitEnv(),
  }).trim();
}

function real(path: string): string {
  return realpathSync.native(path);
}

function commitFile(dir: string, name: string): void {
  writeFileSync(join(dir, name), `${name}\n`);
  run(dir, ["add", name]);
  run(dir, ["commit", "-q", "-m", `add ${name}`]);
}

/** Creates a repository on `main` with one commit. */
function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  run(dir, ["init", "-q"]);
  run(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  commitFile(dir, "README.md");
}

/** Creates a bare `origin` with `main` pushed from a clone, and returns the clone's path. */
function cloneWithOrigin(base: string): string {
  const origin = join(base, "origin.git");
  const clone = join(base, "clone");
  mkdirSync(origin);
  run(origin, ["init", "--bare", "-q"]);
  initRepo(clone);
  run(clone, ["remote", "add", "origin", origin]);
  run(clone, ["push", "-q", "-u", "origin", "main"]);
  return clone;
}

/** Sorts `[path, branch]` pairs so two listings can be compared. */
function sortedPairs(pairs: [string, string | undefined][]) {
  return pairs.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Two to four branch names where none is `main` and none is a folder of another (git can't hold both `a` and `a/b`). */
function drawBranchNames(tc: hegel.TestCase): string[] {
  const names = tc.draw(
    gs.arrays(branchName(), { minSize: 1, maxSize: 4, unique: true }),
  );
  tc.assume(!names.includes("main"));
  tc.assume(names.every((a) => names.every((b) => !b.startsWith(`${a}/`))));
  return names;
}

describe("worktree round trip", () => {
  it("lists the primary clone and the added worktrees, then only the primary after removal", () => {
    hegel.test((tc) => {
      const names = drawBranchNames(tc);
      withTempDir((base) => {
        const clone = cloneWithOrigin(base);
        const added = names.map((name, i) => {
          const path = join(base, `wt-${i}`);
          const result = addWorktree(clone, path, name, "new");
          assert.equal(result.ok, true, `${name}: ${result.stderr}`);
          return { path, name };
        });

        const expected = sortedPairs([
          [real(clone), "main"],
          ...added.map(({ path, name }): [string, string] => [
            real(path),
            name,
          ]),
        ]);
        const label = JSON.stringify(names);
        const listed = sortedPairs(
          listWorktrees(clone).map((w): [string, string | undefined] => [
            real(w.path),
            w.branch,
          ]),
        );
        assert.deepEqual(listed, expected, label);

        for (const { path } of added) {
          const result = removeWorktree(clone, path, false);
          assert.equal(result.ok, true, `${label}: ${result.stderr}`);
        }
        const remaining = listWorktrees(clone);
        assert.equal(remaining.length, 1, label);
        assert.equal(real(remaining[0]?.path ?? ""), real(clone), label);
      });
    }, REPO_CASES);
  });
});

describe("branchState consistency", () => {
  it("is unmerged exactly when the branch is not merged, and merged exactly when it has no commits ahead", () => {
    hegel.test((tc) => {
      const ahead = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
      withTempDir((base) => {
        const clone = cloneWithOrigin(base);
        const path = join(base, "feature");
        const result = addWorktree(clone, path, "feature", "new");
        assert.equal(result.ok, true, result.stderr);
        for (let i = 0; i < ahead; i++) {
          commitFile(path, `ahead-${i}.txt`);
        }

        const state = branchState(clone, path, "feature");
        const label = `${ahead} commits ahead`;
        assert.equal(state.unmerged, !state.mergedIntoDefault, label);
        assert.equal(state.mergedIntoDefault, ahead === 0, label);
      });
    }, REPO_CASES);
  });
});
