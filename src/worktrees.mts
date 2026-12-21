import { mkdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  addWorktree,
  branchExists,
  branchState,
  defaultBranch,
  deleteBranch,
  git,
  listWorktrees,
  pruneWorktreeMetadata,
  removeWorktree,
  type AddWorktreeMode,
  type BranchState,
} from "./git.mts";
import { resolveName, shortHash, slugify } from "./names.mts";

/** The longest folder name, matching the limit in names.mts. */
const MAX_SLUG_LENGTH = 60;

/** A worktree that weka manages. The primary clone is never an entry. */
export interface Entry {
  /** The branch, or the folder name when the worktree is detached. */
  name: string;
  /** The folder's basename. */
  slug: string;
  path: string;
  branch: string | undefined;
  head: string;
}

export type CreateResult =
  | { ok: true; entry: Entry; how: AddWorktreeMode }
  | { ok: false; error: string };

export interface RemovalDecision {
  allowed: boolean;
  reasons: string[];
}

export interface RemoveResult {
  ok: boolean;
  error?: string;
  branchDeleted: boolean;
}

export interface PruneCandidate {
  entry: Entry;
  reason: "merged" | "gone upstream" | "all";
  state: BranchState;
}

/** Removes trailing `-` and `.`, as names.mts does. */
function trimTail(text: string): string {
  return text.replace(/[-.]+$/, "");
}

/** Lists the managed worktrees of `repo`, without the primary clone. */
export function listEntries(repo: string): Entry[] {
  return listWorktrees(repo)
    .slice(1)
    .map((worktree) => {
      const slug = basename(worktree.path);
      return {
        name: worktree.branch ?? slug,
        slug,
        path: worktree.path,
        branch: worktree.branch,
        head: worktree.head,
      };
    });
}

/**
 * The folder name for `name`. When it collides with an existing slug
 * (case-insensitively), a hash of `name` is appended.
 */
export function pickSlug(
  name: string,
  existingSlugs: readonly string[],
): string {
  const base = slugify(name);
  const taken = new Set(existingSlugs.map((slug) => slug.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;

  const suffix = `-${shortHash(name)}`;
  let slug = `${trimTail(base.slice(0, MAX_SLUG_LENGTH - suffix.length))}${suffix}`;
  // A hash collision is very unlikely, but a counter guarantees uniqueness.
  for (let n = 2; taken.has(slug.toLowerCase()); n++) {
    const counter = `-${n}`;
    slug = `${trimTail(base.slice(0, MAX_SLUG_LENGTH - counter.length))}${counter}`;
  }
  return slug;
}

/** The managed worktree that `input` names, by branch name or by slug. */
export function resolveEntry(repo: string, input: string): Entry | undefined {
  const entries = listEntries(repo);
  const match = resolveName(input, entries);
  if (match === undefined) return undefined;
  return entries.find((entry) => entry === match);
}

/**
 * Creates a worktree for `input`. An existing local branch is checked out,
 * an existing remote branch is tracked, and otherwise a new branch is made
 * from the default branch.
 */
export function createWorktree(
  repo: string,
  worktreesDir: string,
  input: string,
): CreateResult {
  if (resolveEntry(repo, input) !== undefined) {
    return { ok: false, error: `${input} already exists` };
  }

  const existing = listEntries(repo);
  const location = branchExists(repo, input);
  const mode: AddWorktreeMode =
    location === "local"
      ? "existing-local"
      : location === "remote"
        ? "existing-remote"
        : "new";
  const branch = input;
  const path = join(
    worktreesDir,
    pickSlug(
      input,
      existing.map((e) => e.slug),
    ),
  );

  try {
    mkdirSync(worktreesDir, { recursive: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `can't create ${worktreesDir}: ${reason}` };
  }

  const added = addWorktree(repo, path, branch, mode);
  if (!added.ok) {
    return { ok: false, error: added.stderr || "git worktree add failed" };
  }

  const target = resolve(path);
  const entry = listEntries(repo).find((e) => e.path === target) ?? {
    name: branch,
    slug: basename(target),
    path: target,
    branch,
    head: git(target, ["rev-parse", "HEAD"]).stdout,
  };
  return { ok: true, entry, how: mode };
}

/**
 * Whether removing a worktree in this state needs `--force`. `force` allows
 * removal anyway, but never changes the reasons.
 */
export function decideRemoval(
  state: BranchState,
  options: { force: boolean },
): RemovalDecision {
  const reasons: string[] = [];
  if (state.dirty) reasons.push("uncommitted changes");
  if (state.unpushed) reasons.push("unpushed commits");
  if (state.unmerged) reasons.push("unmerged commits");
  return { allowed: options.force || reasons.length === 0, reasons };
}

/**
 * Removes the worktree, then optionally its branch, then the worktree's
 * administrative data. The branch is removed even when git refuses to delete it.
 */
export function removeEntry(
  repo: string,
  entry: Entry,
  options: { force: boolean; deleteBranch: boolean },
): RemoveResult {
  const removed = removeWorktree(repo, entry.path, options.force);
  if (!removed.ok) {
    return { ok: false, error: removed.stderr, branchDeleted: false };
  }

  let branchDeleted = false;
  let error: string | undefined;
  if (options.deleteBranch && entry.branch !== undefined) {
    const deleted = deleteBranch(repo, entry.branch, options.force);
    branchDeleted = deleted.ok;
    if (!deleted.ok) error = deleted.stderr;
  }

  const pruned = pruneWorktreeMetadata(repo);
  if (!pruned.ok && error === undefined) error = pruned.stderr;

  return error === undefined
    ? { ok: true, branchDeleted }
    : { ok: false, error, branchDeleted };
}

/** The default branch's ref, preferring origin's copy as branchState does. */
function defaultRef(repo: string): string {
  const current = defaultBranch(repo);
  return git(repo, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/remotes/origin/${current}`,
  ]).ok
    ? `refs/remotes/origin/${current}`
    : `refs/heads/${current}`;
}

/** The state of a detached worktree, judged by its commit alone. */
function detachedState(repo: string, entry: Entry): BranchState {
  const dirty = git(entry.path, ["status", "--porcelain"]).stdout !== "";
  const mergedIntoDefault = git(repo, [
    "merge-base",
    "--is-ancestor",
    entry.head,
    defaultRef(repo),
  ]).ok;
  return {
    dirty,
    unpushed: !mergedIntoDefault,
    unmerged: !mergedIntoDefault,
    mergedIntoDefault,
    goneUpstream: false,
  };
}

/** The state of a managed worktree, relative to the default branch and its upstream. */
export function entryState(repo: string, entry: Entry): BranchState {
  return entry.branch === undefined
    ? detachedState(repo, entry)
    : branchState(repo, entry.path, entry.branch);
}

/**
 * The worktrees that `prune` would remove. A branch that is merged into the
 * default branch is a candidate, as is one whose upstream is gone. With `all`,
 * every other worktree is a candidate too, and so are detached ones. The
 * default branch is never a candidate.
 */
export function pruneCandidates(
  repo: string,
  options: { all: boolean },
): PruneCandidate[] {
  const current = defaultBranch(repo);
  const candidates: PruneCandidate[] = [];
  for (const entry of listEntries(repo)) {
    if (entry.branch === undefined && !options.all) continue;
    if (entry.branch === current) continue;

    const state =
      entry.branch === undefined
        ? detachedState(repo, entry)
        : branchState(repo, entry.path, entry.branch);

    let reason: PruneCandidate["reason"] | undefined;
    if (state.mergedIntoDefault) reason = "merged";
    else if (state.goneUpstream) reason = "gone upstream";
    else if (options.all) reason = "all";
    if (reason !== undefined) candidates.push({ entry, reason, state });
  }
  return candidates;
}

/** Resolves `p` and, on Windows, lowercases it so that comparisons ignore case. */
function normaliseForComparison(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Whether `path` is `dir` or inside it. On Windows the comparison ignores case.
 */
export function isInside(path: string, dir: string): boolean {
  const rel = relative(
    normaliseForComparison(dir),
    normaliseForComparison(path),
  );
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}
