import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { exec } from "./exec.mts";

/** The outcome of a git command. `stdout` and `stderr` are trimmed. */
export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface WorktreeInfo {
  /** The absolute path of the worktree. */
  path: string;
  head: string;
  /** The short branch name, or undefined when the worktree is detached. */
  branch: string | undefined;
  bare: boolean;
  prunable: boolean;
  /** Locked with `git worktree lock`, so git won't remove it. */
  locked: boolean;
}

export interface BranchState {
  /** Uncommitted or untracked files in the worktree. */
  dirty: boolean;
  /** Commits that aren't on the branch's upstream (or, without one, that aren't merged). */
  unpushed: boolean;
  /** Changes that aren't in the default branch. */
  unmerged: boolean;
  /** See isMergedInto. */
  mergedIntoDefault: boolean;
  /** The branch's upstream isn't on the remote: deleted there, or never pushed. */
  goneUpstream: boolean;
  /** The branch's tip is the same commit as the default branch's tip. */
  tipIsDefaultTip: boolean;
  /**
   * The branch was never pushed, and has uncommitted changes, or is unmerged
   * with commits that aren't on any remote branch.
   */
  unpublishedWork: boolean;
}

export type BranchLocation = "local" | "remote" | "none";

export type AddWorktreeMode = "existing-local" | "existing-remote" | "new";

/**
 * Runs `git <args>` in `cwd`. Never throws: a failure to start git is reported
 * as `ok: false` with the error message in `stderr`.
 */
export function git(cwd: string, args: readonly string[]): GitResult {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error !== undefined) {
    return { ok: false, stdout: "", stderr: result.error.message };
  }
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function refExists(repo: string, ref: string): boolean {
  return git(repo, ["show-ref", "--verify", "--quiet", ref]).ok;
}

/**
 * The repository's default branch: `configured` (from weka.json) if given, else
 * origin/HEAD if set, else init.defaultBranch when that branch exists locally,
 * else `main` or `master` if either exists, else the current branch.
 */
export function defaultBranch(repo: string, configured?: string): string {
  if (configured !== undefined) return configured;
  const originHead = git(repo, [
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (originHead.ok && originHead.stdout !== "") {
    return originHead.stdout.replace(/^origin\//, "");
  }

  const initial = git(repo, ["config", "init.defaultBranch"]).stdout;
  if (initial !== "" && refExists(repo, `refs/heads/${initial}`)) {
    return initial;
  }
  for (const name of ["main", "master"]) {
    if (refExists(repo, `refs/heads/${name}`)) return name;
  }
  return git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout;
}

/** The worktrees of the repository at `repo`; the first is the primary clone. Empty when git fails. */
export function listWorktrees(repo: string): WorktreeInfo[] {
  const result = git(repo, ["worktree", "list", "--porcelain"]);
  if (!result.ok) return [];

  const worktrees: WorktreeInfo[] = [];
  let current: WorktreeInfo | undefined;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = {
        path: resolve(line.slice("worktree ".length)),
        head: "",
        branch: undefined,
        bare: false,
        prunable: false,
        locked: false,
      };
      worktrees.push(current);
    } else if (current === undefined) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .replace(/^refs\/heads\//, "");
    } else if (line === "bare") {
      current.bare = true;
    } else if (line.startsWith("prunable")) {
      current.prunable = true;
    } else if (/^locked( |$)/.test(line)) {
      current.locked = true;
    }
  }
  return worktrees;
}

/**
 * The ref for the default branch `name`, preferring origin's copy when it
 * exists, as addWorktree and branchState compare against.
 */
export function defaultRef(repo: string, name: string): string {
  return refExists(repo, `refs/remotes/origin/${name}`)
    ? `refs/remotes/origin/${name}`
    : `refs/heads/${name}`;
}

/** Whether `name` is a local branch, a remote-tracking branch on origin, or neither. */
export function branchExists(repo: string, name: string): BranchLocation {
  if (refExists(repo, `refs/heads/${name}`)) return "local";
  if (refExists(repo, `refs/remotes/origin/${name}`)) return "remote";
  return "none";
}

/**
 * The full ref of the branch that a user calls `name`: a local one, or else
 * origin's. `origin/<name>` means origin's. Undefined when there is none.
 */
export function branchRef(repo: string, name: string): string | undefined {
  return [
    `refs/heads/${name}`,
    `refs/remotes/origin/${name}`,
    ...(name.startsWith("origin/") ? [`refs/remotes/${name}`] : []),
  ].find((ref) => refExists(repo, ref));
}

/** Fetches and prunes from origin. Succeeds without doing anything when there is no origin. */
export function fetchPrune(repo: string): { ok: boolean; stderr: string } {
  if (!git(repo, ["remote", "get-url", "origin"]).ok) {
    return { ok: true, stderr: "" };
  }
  noteBeforePruning(repo);
  const result = git(repo, ["fetch", "--prune", "origin"]);
  return { ok: result.ok, stderr: result.stderr };
}

/**
 * Adds a worktree at `path` for `branch`. `new` creates the branch from `base`
 * (default: defaultBranch(repo)), preferring `origin/<base>` when it exists, or
 * from the ref `start` when it is given.
 */
export function addWorktree(
  repo: string,
  path: string,
  branch: string,
  mode: AddWorktreeMode,
  base?: string,
  start?: string,
): { ok: boolean; stderr: string } {
  const target = resolve(repo, path);
  let args: string[];
  if (mode === "existing-local") {
    args = ["worktree", "add", target, branch];
  } else if (mode === "existing-remote") {
    args = [
      "worktree",
      "add",
      "--track",
      "-b",
      branch,
      target,
      `origin/${branch}`,
    ];
  } else {
    const commit = start ?? defaultRef(repo, base ?? defaultBranch(repo));
    args = ["worktree", "add", "--no-track", "-b", branch, target, commit];
  }
  const result = git(repo, args);
  if (result.ok && mode === "new") trackOrigin(repo, branch);
  return { ok: result.ok, stderr: result.stderr };
}

/**
 * Makes origin's branch of the same name the upstream of a new branch, so that
 * `git push` and `git pull` need no arguments. It is done now, on the host,
 * because git in a dev container can't always write the config: on Windows,
 * the mounted file refuses the chmod that git does. The upstream isn't on the
 * remote until the branch is pushed.
 */
function trackOrigin(repo: string, branch: string): void {
  if (!git(repo, ["remote", "get-url", "origin"]).ok) return;
  git(repo, ["config", unpushedKey(branch), "true"]);
  git(repo, ["config", `branch.${branch}.remote`, "origin"]);
  git(repo, ["config", `branch.${branch}.merge`, `refs/heads/${branch}`]);
}

/** Set on a branch until origin is seen to have it. */
const unpushedKey = (branch: string): string => `branch.${branch}.wekaUnpushed`;

/** Whether `branch` has never been on origin. Notes it once it is. */
function neverPushed(repo: string, branch: string): boolean {
  const key = unpushedKey(branch);
  if (!git(repo, ["config", "--get", key]).ok) return false;
  if (!refExists(repo, `refs/remotes/origin/${branch}`)) return true;
  git(repo, ["config", "--unset", key]);
  return false;
}

/** Notes every branch that origin has now, before a fetch forgets the deleted ones. */
function noteBeforePruning(repo: string): void {
  const marked = git(repo, [
    "config",
    "--name-only",
    "--get-regexp",
    "^branch\\..*\\.wekaunpushed$",
  ]).stdout;
  for (const key of marked.split("\n").filter(Boolean)) {
    neverPushed(repo, key.slice("branch.".length, key.lastIndexOf(".")));
  }
}

/** Whether `branch` has commits that are neither in `base` nor on any remote branch. */
function hasOwnCommits(repo: string, branch: string, base: string): boolean {
  const own = git(repo, [
    "rev-list",
    "--count",
    `refs/heads/${branch}`,
    "--not",
    "--remotes",
    base,
  ]);
  return !own.ok || Number(own.stdout) > 0;
}

/**
 * Whether merging `commit` into `ref` would leave `ref`'s files as they are. A
 * conflict counts as a change, and so does git older than 2.38.
 */
function mergeChangesNothing(
  repo: string,
  commit: string,
  ref: string,
): boolean {
  // Settings that can drop the commit's changes without a conflict.
  const drivers = git(repo, [
    "config",
    "--name-only",
    "--get-regexp",
    "^merge\\..*\\.driver$",
  ]).stdout;
  const settings = [
    ...drivers
      .split("\n")
      .filter(Boolean)
      .map((key) => `${key}=false`),
    "merge.union.driver=false",
    "merge.renormalize=false",
  ];
  const merged = git(repo, [
    ...settings.flatMap((setting) => ["-c", setting]),
    "merge-tree",
    "--write-tree",
    ref,
    commit,
  ]);
  return (
    merged.ok &&
    merged.stdout === git(repo, ["rev-parse", `${ref}^{tree}`]).stdout
  );
}

/**
 * The patch ids of the commits in `range` that change files, without merge
 * commits. Undefined when git fails, as `--verbatim` does before git 2.39.
 * `git cherry` won't do: it ignores whitespace, and the submodules that
 * .gitmodules says to ignore.
 */
function patchIds(repo: string, range: string): string[] | undefined {
  const run = (args: string[], input?: Buffer): Buffer | undefined => {
    // Not as text: two changes in another encoding would read the same.
    const result = spawnSync("git", args, {
      cwd: repo,
      input,
      maxBuffer: 1024 * 1024 * 1024,
      // As git() does: a partial clone fetches what the diff needs.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return result.status === 0 ? result.stdout : undefined;
  };
  const commits = run(["rev-list", "--no-merges", range]);
  const patches =
    commits &&
    run(
      [
        "diff-tree",
        "--stdin",
        "-p",
        "--full-index",
        "--ignore-submodules=none",
      ],
      commits,
    );
  const ids = patches && run(["patch-id", "--verbatim"], patches);
  return ids
    ?.toString()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(0, line.indexOf(" ")));
}

/**
 * Whether the merge commits in `range` only merge, without changes of their own
 * such as a resolved conflict. A merge of more than two commits can't be checked.
 */
function mergesAddNothing(repo: string, range: string): boolean {
  const octopus = git(repo, ["rev-list", "--min-parents=3", range]);
  const changes = git(repo, [
    "log",
    "--merges",
    "--remerge-diff",
    // log.showSignature would add output to a signed merge.
    "--no-show-signature",
    "--ignore-submodules=none",
    "--format=",
    range,
  ]);
  return (
    octopus.ok && octopus.stdout === "" && changes.ok && changes.stdout === ""
  );
}

/** A commit with all the changes of `commit` since it left `ref`, on no branch. */
function squashOf(
  repo: string,
  commit: string,
  ref: string,
): string | undefined {
  const base = git(repo, ["merge-base", ref, commit]);
  if (!base.ok) return undefined;
  const squashed = git(repo, [
    // commit-tree needs an identity, which the user may not have set.
    "-c",
    "user.name=weka",
    "-c",
    "user.email=weka@localhost",
    "commit-tree",
    `${commit}^{tree}`,
    "-p",
    base.stdout,
    "-m",
    "squashed",
  ]);
  return squashed.ok ? squashed.stdout : undefined;
}

/**
 * Whether `ref` has the patches of `commit`: one for each of its commits, as
 * after a rebase, or one for all of them together, as after a squash merge.
 */
function hasPatches(repo: string, commit: string, ref: string): boolean {
  const there = patchIds(repo, `${commit}..${ref}`);
  const own = patchIds(repo, `${ref}..${commit}`);
  if (there === undefined || own === undefined) return false;
  const known = new Set(there);
  const isThere = (id: string): boolean => known.has(id);
  if (own.every(isThere) && mergesAddNothing(repo, `${ref}..${commit}`)) {
    return true;
  }
  // With some commits there on their own, the net patch can match one of them
  // although a later commit undid another, so it says nothing.
  if (own.some(isThere)) return false;

  const squashed = squashOf(repo, commit, ref);
  if (squashed === undefined) return false;
  const all = patchIds(repo, `${ref}..${squashed}`);
  return all?.every(isThere) === true;
}

/**
 * Whether the changes of `commit` are in `ref`: it is an ancestor of `ref`, or
 * it was squash-merged or rebased onto it. Both checks of the second are needed.
 * The patches alone miss a revert on `ref`, and the merge alone misses a later
 * commit that puts a line back to how it was.
 */
export function isMergedInto(
  repo: string,
  commit: string,
  ref: string,
): boolean {
  if (git(repo, ["merge-base", "--is-ancestor", commit, ref]).ok) return true;
  // Commits that change no files, such as an empty one, are in no other commit.
  if (git(repo, ["diff", "--quiet", `${ref}...${commit}`]).ok) return false;
  return (
    mergeChangesNothing(repo, commit, ref) && hasPatches(repo, commit, ref)
  );
}

/** Removes the worktree at `path`. `force` also removes one with local changes. */
export function removeWorktree(
  repo: string,
  path: string,
  force: boolean,
): { ok: boolean; stderr: string } {
  const args = ["worktree", "remove"];
  if (force) args.push("--force");
  args.push(path);
  const result = git(repo, args);
  return { ok: result.ok, stderr: result.stderr };
}

/** Deletes a local branch: `-d` by default, `-D` when `force` is set. */
export function deleteBranch(
  repo: string,
  branch: string,
  force: boolean,
): { ok: boolean; stderr: string } {
  const result = git(repo, ["branch", force ? "-D" : "-d", branch]);
  return { ok: result.ok, stderr: result.stderr };
}

/**
 * Whether the worktree at `path` may have uncommitted changes, erring on the side
 * of yes: a `git status` that fails counts, and so does one with more output than
 * git() allows. A worktree whose folder is missing has none.
 */
function mayBeDirty(path: string): boolean {
  if (!existsSync(path)) return false;
  const status = exec(
    "git",
    ["status", "--porcelain", "--untracked-files=normal"],
    { cwd: path },
  );
  return !status.ok || status.stdout !== "";
}

/**
 * The state of `branch`, checked out at `worktreePath`, relative to the default
 * branch `base` (default: defaultBranch(repo)) and its upstream.
 */
export function branchState(
  repo: string,
  worktreePath: string,
  branch: string,
  base?: string,
): BranchState {
  const dirty =
    git(worktreePath, ["status", "--porcelain", "--untracked-files=normal"])
      .stdout !== "";

  const ref = defaultRef(repo, base ?? defaultBranch(repo));
  const mergedIntoDefault = isMergedInto(repo, `refs/heads/${branch}`, ref);
  const unmerged = !mergedIntoDefault;

  const goneUpstream = git(repo, [
    "for-each-ref",
    "--format=%(upstream:track)",
    `refs/heads/${branch}`,
  ]).stdout.includes("[gone]");

  // A missing upstream has nothing to compare against, so it counts as no upstream.
  const upstream = goneUpstream
    ? undefined
    : git(repo, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]);
  let unpushed = unmerged;
  if (upstream?.ok) {
    const ahead = git(repo, [
      "rev-list",
      "--count",
      `${upstream.stdout}..refs/heads/${branch}`,
    ]);
    unpushed = !ahead.ok || Number(ahead.stdout) > 0;
  }

  const tipIsDefaultTip =
    git(repo, ["rev-parse", `refs/heads/${branch}`]).stdout ===
    git(repo, ["rev-parse", ref]).stdout;

  const unpublishedWork =
    neverPushed(repo, branch) &&
    (mayBeDirty(worktreePath) ||
      (!mergedIntoDefault && hasOwnCommits(repo, branch, ref)));

  return {
    dirty,
    unpushed,
    unmerged,
    mergedIntoDefault,
    goneUpstream,
    tipIsDefaultTip,
    unpublishedWork,
  };
}
