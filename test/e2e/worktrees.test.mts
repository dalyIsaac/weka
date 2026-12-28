import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { makeFakeDocker } from "../support/fake-docker.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "../support/repo-template.mts";
import {
  FIXTURE_REPO,
  ensureBuilt,
  makeTempDir,
  removeDir,
  runCli,
  type CliResult,
} from "./helpers.mts";

/** So weka never reaches the developer's Docker. */
const fake = makeFakeDocker();

/** Every git and weka child process runs with this, so developer git config never applies. */
function env(): NodeJS.ProcessEnv {
  return fake.env(isolatedGitEnv());
}

/** `git` in `cwd`, with its output trimmed. Throws when git fails. */
function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: env(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Runs weka in `cwd` with the isolated environment and optional stdin. */
function weka(cwd: string, args: readonly string[], input?: string): CliResult {
  return runCli(cwd, args, env(), input);
}

interface Fixture {
  /** The primary clone, on main, with origin set up. */
  primary: string;
  /** The bare origin repository. */
  origin: string;
  /** Where weka puts worktrees by default: a folder beside the clone. */
  worktrees: string;
}

const created: string[] = [];

/** Built once in `before` from a copy of the fixture. It is never modified. */
let template: RepoTemplate;

function track(path: string): string {
  created.push(path);
  return path;
}

/**
 * A fresh clone of the fixture, pushed to a fresh bare origin, copied from the
 * template. Both live inside one temporary folder, which is removed after the run.
 */
function freshRepo(): Fixture {
  const dir = track(makeTempDir());
  const { origin, clone: primary } = template.cloneTemplate(dir);
  const worktrees = `${primary}.worktrees`;
  return { primary, origin, worktrees };
}

/**
 * A fresh repository whose primary clone folder is called `name`, so that
 * `weka new name` has a worktree that shares the primary clone's folder name.
 */
function freshRepoNamed(name: string): Fixture {
  const dir = track(makeTempDir());
  const { origin, clone } = template.cloneTemplate(dir);
  const primary = join(dir, name);
  renameSync(clone, primary);
  return { primary, origin, worktrees: `${primary}.worktrees` };
}

/**
 * Makes `name` a worktree whose commit is in origin's main, while local main is
 * behind it and another branch is checked out in the primary clone. The branch
 * has no upstream, so only the default branch says it is merged.
 */
function mergedIntoOriginOnly(fx: Fixture, name: string): string {
  const path = newWorktree(fx, name);
  commitIn(path, name);
  const next = git(path, [
    "commit-tree",
    "HEAD^{tree}",
    "-p",
    "HEAD",
    "-m",
    "After",
  ]);
  git(path, ["push", "-q", "origin", `${next}:refs/heads/main`]);
  git(fx.primary, ["switch", "-q", "-c", "other"]);
  return path;
}

/** The folder of the worktree that has `branch` checked out, or undefined. */
function worktreeOf(cwd: string, branch: string): string | undefined {
  let current: string | undefined;
  for (const line of git(cwd, ["worktree", "list", "--porcelain"]).split(
    /\r?\n/,
  )) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    if (line === `branch refs/heads/${branch}`) return current;
  }
  return undefined;
}

/** Creates a worktree with `weka new` and returns its folder. */
function newWorktree(fx: Fixture, name: string): string {
  const result = weka(fx.primary, ["new", name]);
  assert.equal(result.status, 0, result.stderr);
  const path = worktreeOf(fx.primary, name);
  assert.ok(path, `a worktree for ${name}`);
  return path;
}

/** Commits a new file in `dir`. */
function commitIn(dir: string, name: string): void {
  writeFileSync(join(dir, `${name}.txt`), name);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", `Add ${name}`]);
}

/** Squashes `branch` into main in the primary clone, and pushes main. */
function squashIntoMain(fx: Fixture, branch: string): void {
  git(fx.primary, ["merge", "--squash", "-q", branch]);
  git(fx.primary, ["commit", "-q", "-m", "Squash"]);
  git(fx.primary, ["push", "-q", "origin", "main"]);
}

/** Leaves an untracked file in `dir`, so it has uncommitted changes. */
function makeDirty(dir: string): void {
  writeFileSync(join(dir, "untracked.txt"), "uncommitted");
}

/** Whether a file or folder exists. */
function exists(path: string): boolean {
  return existsSync(path);
}

/** The branch names that exist in `repo`. */
function branches(repo: string): string[] {
  return git(repo, ["branch", "--format=%(refname:short)"])
    .split(/\r?\n/)
    .filter((name) => name !== "");
}

before(() => {
  ensureBuilt();
  template = createRepoTemplate({ fixture: FIXTURE_REPO });
});

after(() => {
  template.dispose();
  fake.remove();
  for (const path of created) removeDir(path);
});

describe("weka new", () => {
  it("creates a new branch from the default branch", () => {
    const fx = freshRepo();
    const result = weka(fx.primary, ["new", "feat/one"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /created from main/);
    assert.match(result.stdout, /Created the dev container for feat\/one\./);
    const path = join(fx.worktrees, "feat-one");
    assert.ok(exists(path), "the folder is feat-one");
    assert.equal(
      git(fx.primary, ["rev-parse", "feat/one"]),
      git(fx.primary, ["rev-parse", "main"]),
    );
  });

  it("checks out an existing local branch", () => {
    const fx = freshRepo();
    git(fx.primary, ["branch", "local-only"]);

    const result = weka(fx.primary, ["new", "local-only"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /existing local branch/);
    assert.ok(worktreeOf(fx.primary, "local-only"));
  });

  it("tracks an existing remote branch", () => {
    const fx = freshRepo();
    git(fx.primary, ["push", "-q", "origin", "main:refs/heads/remote-only"]);
    assert.ok(!branches(fx.primary).includes("remote-only"));

    const result = weka(fx.primary, ["new", "remote-only"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /existing remote branch origin\/remote-only/);
    const path = worktreeOf(fx.primary, "remote-only");
    assert.ok(path);
    assert.equal(
      git(path, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
      "origin/remote-only",
    );
  });

  it("turns a slash in the name into a dash in the folder", () => {
    const fx = freshRepo();
    assert.equal(weka(fx.primary, ["new", "feature/x"]).status, 0);
    assert.ok(exists(join(fx.worktrees, "feature-x")));
  });

  it("adds a hash to the folder when its name is taken", () => {
    const fx = freshRepo();
    assert.equal(weka(fx.primary, ["new", "feature-x"]).status, 0);

    const result = weka(fx.primary, ["new", "feature/x"]);

    assert.equal(result.status, 0, result.stderr);
    const path = worktreeOf(fx.primary, "feature/x") ?? "";
    assert.match(basename(path), /^feature-x-[0-9a-f]{6}$/);
  });

  it("needs a branch or name", () => {
    const fx = freshRepo();
    const result = weka(fx.primary, ["new"]);

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /weka new needs a branch or name/);
  });

  it("branches from the default branch of a real git clone", () => {
    // The template copies repositories, so this one is made by `git clone` as a
    // user's is: its origin/HEAD points at origin's default branch, here `trunk`.
    const fx = freshRepo();
    git(fx.primary, ["switch", "-q", "-c", "trunk"]);
    writeFileSync(join(fx.primary, "trunk.txt"), "trunk\n");
    git(fx.primary, ["add", "-A"]);
    git(fx.primary, ["commit", "-q", "-m", "Work on trunk"]);
    git(fx.primary, ["push", "-q", "origin", "trunk"]);
    git(fx.origin, ["symbolic-ref", "HEAD", "refs/heads/trunk"]);

    const clone = join(track(makeTempDir()), "clone");
    git(fx.primary, ["clone", "-q", fx.origin, clone]);
    assert.equal(
      git(clone, ["symbolic-ref", "refs/remotes/origin/HEAD"]),
      "refs/remotes/origin/trunk",
    );

    const result = weka(clone, ["new", "from-clone"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /created from trunk/);
    assert.equal(
      git(clone, ["rev-parse", "from-clone"]),
      git(clone, ["rev-parse", "origin/trunk"]),
    );
  });
});

describe("weka ls", () => {
  it("lists the same worktrees as git worktree list", () => {
    const fx = freshRepo();
    newWorktree(fx, "alpha");
    newWorktree(fx, "beta/two");

    const result = weka(fx.primary, ["ls"]);

    assert.equal(result.status, 0, result.stderr);
    const rows = result.stdout.trimEnd().split(/\r?\n/).slice(1);
    const listed = git(fx.primary, ["worktree", "list", "--porcelain"])
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree ")).length;
    assert.equal(rows.length, listed);
    assert.match(result.stdout, /\(primary\)/);
    for (const branch of ["alpha", "beta/two", "main"]) {
      assert.ok(result.stdout.includes(branch), branch);
    }
    assert.match(result.stdout, /CONTAINER/);
    assert.match(result.stdout, /\bnone\b/);
  });

  it("marks the worktree that contains the current folder", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "alpha");

    const result = weka(path, ["ls"]);

    assert.equal(result.status, 0, result.stderr);
    const marked = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("*"));
    assert.equal(marked.length, 1);
    assert.ok(marked[0]?.includes("alpha"));
  });

  it("shows a detached worktree as (detached)", () => {
    const fx = freshRepo();
    git(fx.primary, [
      "worktree",
      "add",
      "--detach",
      join(fx.worktrees, "loose"),
      "main",
    ]);

    const result = weka(fx.primary, ["ls"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\(detached\)/);
  });
});

describe("weka rm", () => {
  it("removes a squash-merged worktree and its branch", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "squashed");
    commitIn(path, "squashed");
    squashIntoMain(fx, "squashed");

    const result = weka(fx.primary, [
      "rm",
      "squashed",
      "--yes",
      "--delete-branch",
    ]);

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!exists(path), "the worktree is gone");
    assert.ok(!branches(fx.primary).includes("squashed"));
  });

  it("refuses a dirty worktree, and --force removes it", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "dirty");
    makeDirty(path);

    const refused = weka(fx.primary, ["rm", "dirty", "--yes"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /uncommitted changes/);
    assert.match(refused.stderr, /--force/);
    assert.ok(exists(path));

    const forced = weka(fx.primary, ["rm", "dirty", "--force", "--yes"]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.ok(!exists(path));
  });

  it("refuses a worktree with unpushed commits", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "unpushed");
    commitIn(path, "local");

    const result = weka(fx.primary, ["rm", "unpushed", "--yes"]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /unpushed commits/);
    assert.ok(exists(path));
  });

  it("refuses pushed commits that are not merged into main", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "pushed");
    commitIn(path, "pushed");
    git(path, ["push", "-q", "-u", "origin", "pushed"]);

    const result = weka(fx.primary, ["rm", "pushed", "--yes"]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /unmerged commits/);
    assert.doesNotMatch(result.stderr, /unpushed commits/);
    assert.ok(exists(path));
  });

  it("asks, and removes on y", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "asked");

    const result = weka(fx.primary, ["rm", "asked"], "y\n");

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!exists(path));
  });

  it("aborts on n", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "declined");

    const result = weka(fx.primary, ["rm", "declined"], "n\n");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Aborted/);
    assert.ok(exists(path));
  });

  it("skips the prompt with --yes", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "yes-flag");

    const result = weka(fx.primary, ["rm", "yes-flag", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!exists(path));
  });

  it("still asks with --force alone", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "force-asks");
    makeDirty(path);

    const result = weka(fx.primary, ["rm", "force-asks", "--force"], "n\n");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Aborted/);
    assert.ok(exists(path));
  });

  it("keeps the branch unless --delete-branch is given", () => {
    const fx = freshRepo();
    newWorktree(fx, "kept");
    assert.equal(weka(fx.primary, ["rm", "kept", "--yes"]).status, 0);
    assert.ok(branches(fx.primary).includes("kept"));

    newWorktree(fx, "gone");
    const result = weka(fx.primary, ["rm", "gone", "--yes", "--delete-branch"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!branches(fx.primary).includes("gone"));
  });

  it("needs a branch or name, even inside a worktree", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "bare");

    const fromPrimary = weka(fx.primary, ["rm", "--yes"]);
    assert.equal(fromPrimary.status, 1);
    assert.equal(fromPrimary.stdout, "");
    assert.match(fromPrimary.stderr, /weka rm needs a branch or name/);

    const fromWorktree = weka(path, ["rm", "--yes"]);
    assert.equal(fromWorktree.status, 1);
    assert.match(fromWorktree.stderr, /weka rm needs a branch or name/);
    assert.ok(exists(path));
  });

  it("refuses the worktree the current folder is in", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "here");

    const result = weka(path, ["rm", "here", "--yes"]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /cd out/);
    assert.ok(exists(path));
  });

  it("accepts the branch name or the folder name", () => {
    const fx = freshRepo();
    const byBranch = newWorktree(fx, "feat/orig");
    const bySlug = newWorktree(fx, "feat/slug-test");

    assert.equal(weka(fx.primary, ["rm", "feat/orig", "--yes"]).status, 0);
    assert.equal(weka(fx.primary, ["rm", "feat-slug-test", "--yes"]).status, 0);
    assert.ok(!exists(byBranch));
    assert.ok(!exists(bySlug));
  });

  it("removes a worktree named like the primary clone's folder", () => {
    const fx = freshRepoNamed("widget");
    const path = newWorktree(fx, "widget");

    const result = weka(fx.primary, ["rm", "widget", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Removed worktree/);
    assert.ok(!exists(path));
    assert.ok(branches(fx.primary).includes("widget"));
  });

  it("refuses the primary clone by branch or folder when no worktree matches", () => {
    const fx = freshRepoNamed("widget");

    const byBranch = weka(fx.primary, ["rm", "main", "--yes"]);
    assert.equal(byBranch.status, 1);
    assert.match(
      byBranch.stderr,
      /main is the primary clone, which weka won't remove/,
    );

    const byFolder = weka(fx.primary, ["rm", "widget", "--yes"]);
    assert.equal(byFolder.status, 1);
    assert.match(
      byFolder.stderr,
      /widget is the primary clone, which weka won't remove/,
    );
  });

  it("removes a branch merged into origin's default branch, when the primary clone is behind", () => {
    const fx = freshRepo();
    const path = mergedIntoOriginOnly(fx, "shipped");

    const result = weka(fx.primary, [
      "rm",
      "shipped",
      "--yes",
      "--delete-branch",
    ]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Deleted branch shipped/);
    assert.ok(!exists(path));
    assert.ok(!branches(fx.primary).includes("shipped"));
  });

  it("refuses the primary clone and unknown names", () => {
    const fx = freshRepo();

    const primary = weka(fx.primary, ["rm", "main", "--yes"]);
    assert.equal(primary.status, 1);
    assert.match(primary.stderr, /primary clone/);

    const unknown = weka(fx.primary, ["rm", "nope", "--yes"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /no worktree named nope/);
  });

  it("fetches, so it sees a merge made on origin", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "landed");
    commitIn(path, "landed");
    git(path, ["push", "-q", "-u", "origin", "landed"]);
    // As GitHub does: nothing here hears of it until rm fetches.
    git(fx.origin, ["update-ref", "refs/heads/main", "refs/heads/landed"]);

    const result = weka(fx.primary, ["rm", "landed", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!exists(path));
  });

  it("warns and carries on when it can't fetch", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "offline");
    git(fx.primary, ["remote", "set-url", "origin", `${fx.origin}-missing`]);

    const result = weka(fx.primary, ["rm", "offline", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /couldn't fetch from origin/);
    assert.ok(!exists(path));
  });

  it("warns that it couldn't fetch before it asks or refuses", () => {
    const fx = freshRepo();
    newWorktree(fx, "asked");
    const dirty = newWorktree(fx, "unclean");
    makeDirty(dirty);
    git(fx.primary, ["remote", "set-url", "origin", `${fx.origin}-missing`]);

    const asked = weka(fx.primary, ["rm", "asked"], "n\n");
    const output = `${asked.stdout}${asked.stderr}`;
    const warnings = output.split("couldn't fetch from origin").length - 1;
    assert.equal(warnings, 1, output);
    assert.ok(
      output.indexOf("couldn't fetch") < output.indexOf("Remove the worktree"),
      output,
    );

    const refused = weka(fx.primary, ["rm", "unclean", "--yes"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /couldn't fetch from origin/);
    assert.match(refused.stderr, /uncommitted changes/);
  });
});

describe("weka prune", () => {
  it("removes a squash-merged worktree and its branch", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "squashed");
    commitIn(path, "squashed");
    squashIntoMain(fx, "squashed");

    const result = weka(fx.primary, ["prune", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!exists(path), "the worktree is gone");
    assert.ok(!branches(fx.primary).includes("squashed"));
  });

  it("removes a worktree merged into origin's default branch when the primary clone is behind", () => {
    const fx = freshRepo();
    const path = mergedIntoOriginOnly(fx, "shipped");

    const result = weka(fx.primary, ["prune", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Pruned 1 of 1 worktrees/);
    assert.ok(!exists(path));
    assert.ok(!branches(fx.primary).includes("shipped"));
  });

  it("removes a worktree whose branch is merged, and its branch", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "merged");
    commitIn(path, "merged");
    git(path, ["push", "-q", "-u", "origin", "merged"]);
    git(fx.primary, ["merge", "--no-ff", "-q", "-m", "Merge merged", "merged"]);
    git(fx.primary, ["push", "-q", "origin", "main"]);

    const result = weka(fx.primary, ["prune", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /merged \(merged\)/);
    assert.ok(!exists(path));
    assert.ok(!branches(fx.primary).includes("merged"));
  });

  it("removes a new worktree that was never pushed and has no commits", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "foo");

    const result = weka(fx.primary, ["prune", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /foo \(not on remote\)/);
    assert.ok(!exists(path));
    assert.ok(!branches(fx.primary).includes("foo"));
  });

  it("leaves a never-pushed branch with work of its own, even with --force", () => {
    const fx = freshRepo();
    const changed = newWorktree(fx, "changed");
    makeDirty(changed);
    const ahead = newWorktree(fx, "ahead");
    commitIn(ahead, "ahead");

    const result = weka(fx.primary, ["prune", "--force", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Nothing to prune/);
    assert.ok(exists(changed));
    assert.ok(exists(ahead));
  });

  it("leaves never-pushed work in a branch that is behind or at the default branch", () => {
    const fx = freshRepo();
    const behind = newWorktree(fx, "behind");
    makeDirty(behind);
    commitIn(fx.primary, "later");
    git(fx.primary, ["push", "-q", "origin", "main"]);
    const tip = newWorktree(fx, "tip");
    makeDirty(tip);
    // Hidden from a plain git status, but still work.
    git(fx.primary, ["config", "status.showUntrackedFiles", "no"]);

    const result = weka(fx.primary, [
      "prune",
      "--at-default",
      "--force",
      "--yes",
    ]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Nothing to prune/);
    assert.ok(exists(behind));
    assert.ok(exists(tip));
  });

  it("keeps a never-pushed branch when git status fails", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "broken");
    makeDirty(path);
    const index = git(path, ["rev-parse", "--git-path", "index"]).trim();
    writeFileSync(index, "not an index");

    const result = weka(fx.primary, ["prune", "--force", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Nothing to prune/);
    assert.ok(exists(path));
  });

  it("removes never-pushed work with --all and --force", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "scratch");
    makeDirty(path);

    const result = weka(fx.primary, ["prune", "--all", "--force", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!exists(path));
  });

  it("removes a never-pushed branch whose commits are all on a pushed branch, with --force", () => {
    const fx = freshRepo();
    git(fx.primary, ["switch", "-q", "-c", "shared"]);
    commitIn(fx.primary, "shared");
    git(fx.primary, ["push", "-q", "origin", "shared"]);
    git(fx.primary, ["switch", "-q", "main"]);
    const made = weka(fx.primary, ["new", "copy", "--from", "origin/shared"]);
    assert.equal(made.status, 0, made.stderr);

    const result = weka(fx.primary, ["prune", "--force", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /copy \(not on remote\)/);
  });

  it("leaves a fast-forward merged branch alone, and prunes it with --at-default", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "forwarded");
    commitIn(path, "forwarded");
    git(path, ["push", "-q", "-u", "origin", "forwarded"]);
    git(fx.primary, ["merge", "--ff-only", "-q", "forwarded"]);
    git(fx.primary, ["push", "-q", "origin", "main"]);

    const plain = weka(fx.primary, ["prune", "--yes"]);
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /Nothing to prune/);
    assert.ok(exists(path));
    assert.ok(branches(fx.primary).includes("forwarded"));

    const atDefault = weka(fx.primary, ["prune", "--at-default", "--yes"]);
    assert.equal(atDefault.status, 0, atDefault.stderr);
    assert.match(atDefault.stdout, /forwarded \(at default\)/);
    assert.ok(!exists(path));
    assert.ok(!branches(fx.primary).includes("forwarded"));
  });

  it("removes a merged branch whose upstream was deleted", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "shipped");
    commitIn(path, "shipped");
    git(path, ["push", "-q", "-u", "origin", "shipped"]);
    git(fx.primary, [
      "merge",
      "--no-ff",
      "-q",
      "-m",
      "Merge shipped",
      "shipped",
    ]);
    git(fx.primary, ["push", "-q", "origin", "main"]);
    git(fx.primary, ["push", "-q", "origin", "--delete", "shipped"]);

    const result = weka(fx.primary, ["prune", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!exists(path));
  });

  it("skips an unmerged branch whose upstream was deleted, unless --force", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "abandoned");
    commitIn(path, "abandoned");
    git(path, ["push", "-q", "-u", "origin", "abandoned"]);
    // As GitHub does: nothing here hears of it until prune fetches.
    git(fx.origin, ["branch", "-D", "abandoned"]);

    const skipped = weka(fx.primary, ["prune", "--yes"]);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /Skipped/);
    assert.match(skipped.stdout, /unmerged commits/);
    assert.ok(exists(path));

    const forced = weka(fx.primary, ["prune", "--yes", "--force"]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.ok(!exists(path));
  });

  it("considers unmerged worktrees only with --all", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "keep");
    commitIn(path, "keep");
    git(path, ["push", "-q", "-u", "origin", "keep"]);

    const plain = weka(fx.primary, ["prune", "--dry-run"]);
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /Nothing to prune/);

    const all = weka(fx.primary, ["prune", "--dry-run", "--all"]);
    assert.equal(all.status, 0, all.stderr);
    assert.match(all.stdout, /keep/);
    assert.match(all.stdout, /unmerged commits/);
    assert.ok(exists(path));

    const forced = weka(fx.primary, ["prune", "--all", "--force", "--yes"]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.ok(!exists(path));
  });

  it("changes nothing with --dry-run", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "planned");

    const result = weka(fx.primary, ["prune", "--dry-run", "--all"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Would remove/);
    assert.match(result.stdout, /planned/);
    assert.ok(exists(path));
    assert.ok(branches(fx.primary).includes("planned"));
  });

  it("skips a dirty worktree unless --force is given", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "messy");
    makeDirty(path);

    const skipped = weka(fx.primary, ["prune", "--yes", "--all"]);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /uncommitted changes/);
    assert.ok(exists(path));

    const forced = weka(fx.primary, ["prune", "--yes", "--all", "--force"]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.ok(!exists(path));
  });

  it("asks once for the whole batch", () => {
    const fx = freshRepo();
    const one = newWorktree(fx, "batch-one");
    const two = newWorktree(fx, "batch-two");

    const declined = weka(fx.primary, ["prune", "--all"], "n\n");
    assert.equal(declined.status, 1);
    assert.match(declined.stderr, /Aborted/);
    assert.ok(exists(one) && exists(two));

    const accepted = weka(fx.primary, ["prune", "--all"], "y\n");
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.ok(!exists(one) && !exists(two));
  });

  it("skips the worktree the current folder is in", () => {
    const fx = freshRepo();
    const path = newWorktree(fx, "current");

    const result = weka(path, ["prune", "--yes", "--all"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /worktree you are in/);
    assert.ok(exists(path));
  });

  it("reports nothing to prune", () => {
    const fx = freshRepo();

    const result = weka(fx.primary, ["prune", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Nothing to prune/);
  });
});

/**
 * A repository whose default branch is `develop`, with no origin/HEAD. Its
 * weka.json names develop, and develop is checked out in the primary clone.
 */
function developRepo(defaultBranch: string): Fixture {
  const fx = freshRepo();
  git(fx.primary, ["switch", "-q", "-c", "develop"]);
  writeFileSync(
    join(fx.primary, "weka.json"),
    `${JSON.stringify({ minimumVersion: "0.1.0", defaultBranch, devcontainer: { image: "base" } }, null, 2)}\n`,
  );
  commitIn(fx.primary, "develop");
  git(fx.primary, ["push", "-q", "-u", "origin", "develop"]);
  git(fx.primary, ["remote", "set-head", "origin", "-d"]);
  return fx;
}

describe("defaultBranch in weka.json", () => {
  it("branches new worktrees from the configured default branch", () => {
    const fx = developRepo("develop");

    const result = weka(fx.primary, ["new", "x"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /created from develop/);
    assert.equal(
      git(fx.primary, ["rev-parse", "x"]),
      git(fx.primary, ["rev-parse", "develop"]),
    );
  });

  it("prunes a branch merged into the configured default branch", () => {
    const fx = developRepo("develop");
    const path = newWorktree(fx, "feat");
    commitIn(path, "feat");
    git(path, ["push", "-q", "-u", "origin", "feat"]);
    git(fx.primary, ["merge", "--no-ff", "-q", "-m", "Merge feat", "feat"]);
    git(fx.primary, ["push", "-q", "origin", "develop"]);

    const result = weka(fx.primary, ["prune", "--yes"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /feat \(merged\)/);
    assert.ok(!exists(path));
  });

  it("fails with a clear message when the configured branch doesn't exist", () => {
    const fx = developRepo("nope");

    const result = weka(fx.primary, ["new", "x"]);

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /weka\.json defaultBranch "nope" doesn't exist in this repository/,
    );
  });
});
