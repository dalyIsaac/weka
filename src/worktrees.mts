import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  addWorktree,
  branchExists,
  branchRef,
  branchState,
  defaultBranch,
  defaultRef,
  deleteBranch,
  git,
  isMergedInto,
  listWorktrees,
  removeWorktree,
  type AddWorktreeMode,
  type BranchState,
} from "./git.mts";
import { readClaims } from "./claims.mts";
import { exec } from "./exec.mts";
import { nameKey, resolveName, shortHash, slugify } from "./names.mts";

/** The longest folder name, matching the limit in names.mts. */
const MAX_SLUG_LENGTH = 60;

/** A worktree that weka manages, or the primary clone where one can be used (see primaryEntry). */
export interface Entry {
  /** The branch, or the folder name when the worktree is detached. */
  name: string;
  /** The folder's basename. */
  slug: string;
  /** What weka calls the worktree in its output. See labelOf. */
  label: string;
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
  /** Whether everything was removed: the worktree, and its branch when asked. */
  ok: boolean;
  /** Whether the worktree itself was removed. It can be true even when `ok` is false. */
  worktreeRemoved: boolean;
  branchDeleted: boolean;
  /** Why it failed. After the worktree was removed, it says what is left undone. */
  error?: string;
}

export interface PruneCandidate {
  entry: Entry;
  reason: "merged" | "not on remote" | "at default" | "all";
  state: BranchState;
}

/** Removes trailing `-` and `.`, as names.mts does. */
function trimTail(text: string): string {
  return text.replace(/[-.]+$/, "");
}

/**
 * What to call `entry`, one of `entries`: its folder name when that was chosen,
 * as with `weka new --name`, and its branch when weka made the folder name from
 * it. It always resolves to `entry`, so a folder name that would mean another
 * worktree isn't used.
 */
export function labelOf<T extends Pick<Entry, "name" | "slug">>(
  entry: T,
  entries: readonly T[],
): string {
  const { name, slug } = entry;
  const plain = slugify(name);
  const chosen = slug !== plain && slug !== pickSlug(name, [plain]);
  return chosen && resolveName(slug, entries) === entry ? slug : name;
}

/** Lists the managed worktrees of `repo`, without the primary clone. */
export function listEntries(repo: string): Entry[] {
  const entries = listWorktrees(repo)
    .slice(1)
    .map((worktree) => {
      const slug = basename(worktree.path);
      return {
        name: worktree.branch ?? slug,
        slug,
        label: slug,
        path: worktree.path,
        branch: worktree.branch,
        head: worktree.head,
      };
    });
  // A label depends on the other worktrees, so it needs the whole list.
  for (const entry of entries) entry.label = labelOf(entry, entries);
  return entries;
}

/**
 * The primary clone, for the commands that use its dev container. It is called
 * by its folder name, which stays the same when you switch branches.
 */
export function primaryEntry(repo: string): Entry | undefined {
  const [worktree] = listWorktrees(repo);
  if (worktree === undefined || worktree.bare) return undefined;
  const slug = basename(worktree.path);
  const { path, branch, head } = worktree;
  return { name: slug, slug, label: slug, path, branch, head };
}

/**
 * The folder name for `name`. When it collides with an existing slug
 * (see nameKey), a hash of `name` is appended.
 */
export function pickSlug(
  name: string,
  existingSlugs: readonly string[],
): string {
  const base = slugify(name);
  const taken = new Set(existingSlugs.map(nameKey));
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

/**
 * The other worktrees whose folder has the same name as `entry`'s, ignoring
 * case and the characters that slugify replaces. weka knows a worktree's
 * container, Compose project and ports by that name.
 */
export function slugClashes<T extends Pick<Entry, "slug" | "path">>(
  entry: Pick<Entry, "slug" | "path">,
  entries: readonly T[],
): T[] {
  const key = nameKey(entry.slug);
  return entries.filter(
    (other) => other.path !== entry.path && nameKey(other.slug) === key,
  );
}

/** The managed worktree that `input` names, by branch name or by slug. One already `chosen` in a prompt wins. */
export function resolveEntry(
  repo: string,
  input: string,
  chosen?: Entry,
): Entry | undefined {
  if (chosen !== undefined) return chosen;
  const entries = listEntries(repo);
  const match = resolveName(input, entries);
  if (match === undefined) return undefined;
  return entries.find((entry) => entry === match);
}

/** The names of the files and folders in `dir`. Empty when `dir` doesn't exist. */
function folderNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** How to add a worktree for `branch`, by where the branch already is. */
function addMode(repo: string, branch: string): AddWorktreeMode {
  const location = branchExists(repo, branch);
  if (location === "local") return "existing-local";
  return location === "remote" ? "existing-remote" : "new";
}

/** The ref to create `branch` from, or undefined when `from` isn't given. */
function startPoint(
  repo: string,
  branch: string,
  mode: AddWorktreeMode,
  from: string | undefined,
): { ok: true; ref: string | undefined } | { ok: false; error: string } {
  if (from === undefined) return { ok: true, ref: undefined };
  if (mode !== "new") {
    return {
      ok: false,
      error: `the branch ${branch} already exists, so it can't be created from ${from}. Leave out --from to use it as it is.`,
    };
  }
  const ref = branchRef(repo, from);
  if (ref === undefined) {
    return {
      ok: false,
      error: `there is no branch ${from} to create ${branch} from. If it is new on origin, run 'git fetch' first.`,
    };
  }
  return { ok: true, ref };
}

/**
 * Why a new worktree's folder can't be called `name`, or undefined. A name that
 * was asked for is refused rather than changed, unlike one from pickSlug.
 */
function folderNameProblem(
  name: string,
  existing: readonly Entry[],
  taken: readonly string[],
): string | undefined {
  const slug = slugify(name);
  if (slug !== name) {
    return `${name} can't be used as a folder and container name. Try --name ${slug}`;
  }
  // resolveEntry looks at branches first, so the name would mean that worktree.
  const owner = existing.find((entry) => entry.name === name);
  if (owner !== undefined) {
    return `the name ${name} is taken by the worktree ${owner.path}`;
  }
  const key = nameKey(name);
  return taken.some((other) => nameKey(other) === key)
    ? `the name ${name} is already taken`
    : undefined;
}

/**
 * Creates a worktree for `input`. An existing local branch is checked out,
 * an existing remote branch is tracked, and otherwise a new branch is made
 * from `base` (default: defaultBranch(repo)). With `from`, the branch must be
 * new, and is made from that branch. `name` is the folder name to use instead
 * of one made from `input`.
 */
export function createWorktree(
  repo: string,
  worktreesDir: string,
  input: string,
  base?: string,
  from?: string,
  name?: string,
): CreateResult {
  // Only an exact name is a clash. A slug equal to `input` is not: the new
  // worktree gets a hashed folder name instead (see pickSlug).
  const existing = listEntries(repo);
  if (existing.some((entry) => entry.name === input)) {
    return { ok: false, error: `${input} already exists` };
  }
  // Anything in the worktrees folder takes its name, even if git doesn't know it.
  const taken = [
    ...existing.map((entry) => entry.slug),
    ...folderNames(worktreesDir),
    // The primary clone's dev container goes by its folder name.
    basename(repo),
    // A worktree that was moved still has a container with its old name.
    ...readClaims(repo).flatMap((claim) => claim.names),
  ];
  if (name !== undefined) {
    const problem = folderNameProblem(name, existing, taken);
    if (problem !== undefined) return { ok: false, error: problem };
  }

  const mode = addMode(repo, input);
  const start = startPoint(repo, input, mode, from);
  if (!start.ok) return start;
  const branch = input;
  const path = join(worktreesDir, name ?? pickSlug(input, taken));

  try {
    mkdirSync(worktreesDir, { recursive: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `can't create ${worktreesDir}: ${reason}` };
  }

  const added = addWorktree(repo, path, branch, mode, base, start.ref);
  if (!added.ok) {
    return { ok: false, error: added.stderr || "git worktree add failed" };
  }

  const target = resolve(path);
  const entry = listEntries(repo).find((e) => e.path === target) ?? {
    name: branch,
    slug: basename(target),
    label: name ?? branch,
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
 * Why `git worktree remove` would refuse a worktree that decideRemoval allows,
 * or undefined. Checked first, because its container and data go before it does.
 */
export function removalBlocker(
  repo: string,
  entry: Entry,
  options: { force: boolean },
): string | undefined {
  if (listWorktrees(repo).some((w) => w.path === entry.path && w.locked)) {
    return `it is locked. Unlock it with 'git worktree unlock ${entry.path}'`;
  }
  // git removes a worktree whose folder is missing without any other check.
  if (!existsSync(entry.path)) return undefined;
  const gitfile = statSync(join(entry.path, ".git"), { throwIfNoEntry: false });
  const gitDir = git(entry.path, ["rev-parse", "--absolute-git-dir"]);
  if (gitfile?.isFile() !== true || !gitDir.ok) {
    return `its .git file is missing or broken, so git can't remove it. Run 'git worktree repair' in ${repo} and try again`;
  }
  if (options.force) return undefined;
  if (hasSubmodules(entry.path, gitDir.stdout)) {
    return "it has submodules, and git removes such a worktree only with --force";
  }
  // Again, although decideRemoval has the answer: that reads output too large
  // for git(), and a git status that fails, as no changes.
  const status = exec(
    "git",
    ["status", "--porcelain", "--untracked-files=normal"],
    { cwd: entry.path },
  );
  if (!status.ok) return `git status failed: ${status.stderr}`;
  return status.stdout === "" ? undefined : "it has uncommitted changes";
}

/** Whether git counts the worktree at `path` as one with submodules. */
function hasSubmodules(path: string, gitDir: string): boolean {
  // Kept after the branch that had the submodule is no longer checked out. An
  // empty one counts too.
  if (existsSync(join(gitDir, "modules"))) return true;
  // exec, because its output can be larger than git() allows.
  const index = exec("git", ["ls-files", "--stage", "-z"], { cwd: path });
  // A submodule that was never initialised is an empty folder, and git ignores it.
  return index.stdout
    .split("\0")
    .filter((line) => line.startsWith("160000 "))
    .map((line) => line.slice(line.indexOf("\t") + 1))
    .some((link) => existsSync(join(path, link, ".git")));
}

/**
 * Removes the worktree, then optionally its branch. It leaves git's data on
 * other worktrees alone, even those whose folder is missing, because their
 * containers and ports are found through it. The caller must have checked removal with decideRemoval
 * first: the branch is then deleted with `-D`, because git's `-d` compares
 * against the upstream or the primary clone's HEAD, not the default branch weka
 * used. A failure after the worktree is removed is reported with
 * `worktreeRemoved` set, so the caller can say the worktree is gone.
 */
export function removeEntry(
  repo: string,
  entry: Entry,
  options: { force: boolean; deleteBranch: boolean },
): RemoveResult {
  const removed = removeWorktree(repo, entry.path, options.force);
  if (!removed.ok) {
    return {
      ok: false,
      worktreeRemoved: false,
      error: removed.stderr,
      branchDeleted: false,
    };
  }

  let branchDeleted = false;
  let error: string | undefined;
  if (options.deleteBranch && entry.branch !== undefined) {
    const deleted = deleteBranch(repo, entry.branch, true);
    branchDeleted = deleted.ok;
    if (!deleted.ok) {
      error = `couldn't delete branch ${entry.branch}: ${deleted.stderr}`;
    }
  }

  return error === undefined
    ? { ok: true, worktreeRemoved: true, branchDeleted }
    : { ok: false, worktreeRemoved: true, branchDeleted, error };
}

/** The state of a detached worktree, judged by its commit alone, relative to `base`. */
function detachedState(repo: string, entry: Entry, base: string): BranchState {
  const dirty =
    git(entry.path, ["status", "--porcelain", "--untracked-files=normal"])
      .stdout !== "";
  const ref = defaultRef(repo, base);
  const mergedIntoDefault = isMergedInto(repo, entry.head, ref);
  return {
    dirty,
    unpushed: !mergedIntoDefault,
    unmerged: !mergedIntoDefault,
    mergedIntoDefault,
    goneUpstream: false,
    tipIsDefaultTip: git(repo, ["rev-parse", ref]).stdout === entry.head,
    unpublishedWork: false,
  };
}

/**
 * Whether prune counts a worktree as merged: its changes are in the default
 * branch (see isMergedInto), and its tip is strictly behind it. A tip equal to the default
 * branch's tip (a new branch with no commits, or one fast-forwarded in) is not
 * merged. Prune removes it if its upstream isn't on the remote, or else with `atDefault` or `all`.
 */
export function isMergedCandidate(state: BranchState): boolean {
  return state.mergedIntoDefault && !state.tipIsDefaultTip;
}

/** The state of a managed worktree, relative to the default branch `base` (default: defaultBranch(repo)). */
export function entryState(
  repo: string,
  entry: Entry,
  base?: string,
): BranchState {
  const current = base ?? defaultBranch(repo);
  return entry.branch === undefined
    ? detachedState(repo, entry, current)
    : branchState(repo, entry.path, entry.branch, current);
}

/** Why `prune` would remove a worktree in this state, or undefined when it wouldn't. */
function pruneReason(
  state: BranchState,
  { all, atDefault }: { all: boolean; atDefault?: boolean },
): PruneCandidate["reason"] | undefined {
  // Only --all considers work that was never pushed.
  if (state.unpublishedWork) return all ? "all" : undefined;
  if (isMergedCandidate(state)) return "merged";
  if (state.goneUpstream) return "not on remote";
  if (atDefault && state.tipIsDefaultTip) return "at default";
  return all ? "all" : undefined;
}

/**
 * The worktrees that `prune` would remove, relative to the default branch
 * `base` (default: defaultBranch(repo)).
 * A merged branch is a candidate (see isMergedCandidate), as is one whose
 * upstream isn't on the remote. With `atDefault`, a branch whose tip is the
 * default branch's tip is too. One with unpublished work is none of these. With `all`, every other worktree is a candidate, and so
 * are detached ones. The default branch is never a candidate.
 */
export function pruneCandidates(
  repo: string,
  options: { all: boolean; atDefault?: boolean; base?: string },
): PruneCandidate[] {
  const base = options.base ?? defaultBranch(repo);
  const candidates: PruneCandidate[] = [];
  for (const entry of listEntries(repo)) {
    if (entry.branch === undefined && !options.all) continue;
    if (entry.branch === base) continue;

    const state = entryState(repo, entry, base);

    const reason = pruneReason(state, options);
    if (reason !== undefined) candidates.push({ entry, reason, state });
  }
  return candidates;
}

/** Resolves `p` and, on Windows, lowercases it so that comparisons ignore case. */
function normaliseForComparison(p: string): string {
  const resolved = resolve(p);
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

/**
 * Whether `path` is `dir` or inside it. On Windows and macOS the comparison
 * ignores case.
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
