import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

// src/git.mts spawns git with process.env, so the isolated settings go there too.
// node --test runs each test file in its own process, so this doesn't leak.
Object.assign(process.env, isolatedGitEnv());

import {
  addWorktree,
  branchExists,
  branchState,
  defaultBranch,
  fetchPrune,
  git,
  listWorktrees,
} from "../src/git.mts";
import { isolatedGitEnv } from "./support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "./support/repo-template.mts";
import { withTempDir } from "./support/temp.mts";

let template: RepoTemplate;

before(() => {
  template = createRepoTemplate();
});

after(() => {
  template.dispose();
});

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

/** Creates a repository on `branch` with one commit, and no remote. */
function initRepo(dir: string, branch: string): void {
  mkdirSync(dir, { recursive: true });
  run(dir, ["init", "-q"]);
  run(dir, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  commitFile(dir, "README.md");
}

/** A fresh copy of the template's bare `origin` with `main` pushed, and its clone. Returns both paths. */
function cloneWithOrigin(base: string): { origin: string; clone: string } {
  return template.cloneTemplate(base);
}

/** Adds a worktree for a new branch `branch`, at `base/<name>`, based on origin/main. */
function newWorktree(base: string, clone: string, name: string): string {
  const path = join(base, name);
  const result = addWorktree(clone, path, name, "new");
  assert.equal(result.ok, true, result.stderr);
  return path;
}

describe("git", () => {
  it("returns ok false with stderr instead of throwing", () =>
    withTempDir((base) => {
      const result = git(base, ["not-a-real-command"]);
      assert.equal(result.ok, false);
      assert.notEqual(result.stderr, "");
    }));

  it("returns ok false when the folder doesn't exist", () =>
    withTempDir((base) => {
      const result = git(join(base, "missing"), ["status"]);
      assert.equal(result.ok, false);
    }));
});

describe("defaultBranch", () => {
  it("uses origin/HEAD when it is set", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      run(clone, ["push", "-q", "origin", "main:refs/heads/trunk"]);
      run(clone, ["fetch", "-q", "origin"]);
      run(clone, ["remote", "set-head", "origin", "trunk"]);
      assert.equal(defaultBranch(clone), "trunk");
    }));

  it("falls back to init.defaultBranch, then main, then master, then the current branch", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      // The template has origin/HEAD, as a real clone does; this test is about the fallbacks.
      run(clone, ["remote", "set-head", "origin", "-d"]);

      // Configured branch doesn't exist, so main is used.
      run(clone, ["config", "init.defaultBranch", "trunk"]);
      assert.equal(defaultBranch(clone), "main");

      // Configured branch exists locally, so it is used.
      run(clone, ["branch", "trunk", "main"]);
      assert.equal(defaultBranch(clone), "trunk");

      const masterRepo = join(base, "master-repo");
      initRepo(masterRepo, "master");
      run(masterRepo, ["config", "init.defaultBranch", "develop"]);
      assert.equal(defaultBranch(masterRepo), "master");

      const featureRepo = join(base, "feature-repo");
      initRepo(featureRepo, "feature");
      run(featureRepo, ["config", "init.defaultBranch", "develop"]);
      assert.equal(defaultBranch(featureRepo), "feature");
    }));
});

describe("defaultBranch with a configured name", () => {
  it("returns the configured name, ahead of origin/HEAD", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      assert.equal(defaultBranch(clone, "develop"), "develop");
      assert.equal(defaultBranch(clone), "main");
    }));
});

describe("listWorktrees", () => {
  it("lists the primary clone first, then each added worktree", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const path = newWorktree(base, clone, "feature");

      const list = listWorktrees(clone);
      assert.equal(list.length, 2);
      const [primary, linked] = list;
      assert.ok(primary !== undefined && linked !== undefined);

      assert.equal(real(primary.path), real(clone));
      assert.equal(primary.branch, "main");
      assert.equal(real(linked.path), real(path));
      assert.equal(linked.branch, "feature");
      assert.equal(linked.head, run(clone, ["rev-parse", "origin/main"]));
      assert.equal(linked.bare, false);
      assert.equal(linked.prunable, false);
    }));
});

describe("branchExists", () => {
  it("reports local, remote and missing branches", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      run(clone, ["branch", "local-only"]);
      run(clone, ["push", "-q", "origin", "main:refs/heads/remote-only"]);
      run(clone, ["fetch", "-q", "origin"]);

      assert.equal(branchExists(clone, "main"), "local");
      assert.equal(branchExists(clone, "local-only"), "local");
      assert.equal(branchExists(clone, "remote-only"), "remote");
      assert.equal(branchExists(clone, "nope"), "none");
    }));
});

describe("fetchPrune", () => {
  it("succeeds without an origin remote", () =>
    withTempDir((base) => {
      const repo = join(base, "local");
      initRepo(repo, "main");
      assert.equal(fetchPrune(repo).ok, true);
    }));
});

describe("branchState", () => {
  it("reports a clean branch merged into the default branch", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const path = newWorktree(base, clone, "merged");
      assert.deepEqual(branchState(clone, path, "merged"), {
        dirty: false,
        unpushed: false,
        unmerged: false,
        mergedIntoDefault: true,
        goneUpstream: true,
        tipIsDefaultTip: true,
        unpublishedWork: false,
      });
    }));

  it("reports uncommitted files as dirty", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const path = newWorktree(base, clone, "dirty");
      writeFileSync(join(path, "scratch.txt"), "untracked\n");
      const state = branchState(clone, path, "dirty");
      assert.equal(state.dirty, true);
      assert.equal(state.mergedIntoDefault, true);
    }));

  it("reports commits on a branch without an upstream as unpushed and unmerged", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const path = newWorktree(base, clone, "ahead");
      commitFile(path, "ahead.txt");
      assert.deepEqual(branchState(clone, path, "ahead"), {
        dirty: false,
        unpushed: true,
        unmerged: true,
        mergedIntoDefault: false,
        goneUpstream: true,
        tipIsDefaultTip: false,
        unpublishedWork: true,
      });
    }));

  it("compares against the upstream when there is one", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const path = newWorktree(base, clone, "pushed");
      commitFile(path, "pushed.txt");
      run(path, ["push", "-q", "-u", "origin", "pushed"]);
      assert.equal(branchState(clone, path, "pushed").unpushed, false);
      assert.equal(branchState(clone, path, "pushed").unmerged, true);

      commitFile(path, "more.txt");
      assert.equal(branchState(clone, path, "pushed").unpushed, true);
    }));

  it("reports an upstream deleted on the remote as gone", () =>
    withTempDir((base) => {
      const { origin, clone } = cloneWithOrigin(base);
      const path = newWorktree(base, clone, "gone");
      run(path, ["push", "-q", "-u", "origin", "gone"]);
      run(origin, ["branch", "-D", "gone"]);
      assert.equal(fetchPrune(clone).ok, true);

      assert.equal(branchState(clone, path, "gone").goneUpstream, true);
    }));

  it("sets origin's branch as the upstream of a new branch, to push and pull", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const path = newWorktree(base, clone, "claude/new.one");
      commitFile(path, "new.txt");
      assert.equal(
        branchState(clone, path, "claude/new.one").goneUpstream,
        true,
      );

      // Without -u, which a dev container on Windows can't record.
      run(path, ["push", "-q"]);
      run(path, ["pull", "-q"]);
      const state = branchState(clone, path, "claude/new.one");
      assert.equal(state.goneUpstream, false);
      assert.equal(state.unpushed, false);
    }));

  it("measures against the base it is given, not origin/HEAD", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const path = newWorktree(base, clone, "feat");
      commitFile(path, "feat.txt");
      // develop is at feat's tip, so feat is merged into develop but not main.
      run(clone, ["branch", "develop", "feat"]);

      assert.equal(branchState(clone, path, "feat").unmerged, true);
      const onDevelop = branchState(clone, path, "feat", "develop");
      assert.equal(onDevelop.unmerged, false);
      assert.equal(onDevelop.tipIsDefaultTip, true);
    }));
});
