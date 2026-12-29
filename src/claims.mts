import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { GITFILE_COPY } from "./devcontainer-config.mts";
import { git } from "./git.mts";
import { nameKey } from "./names.mts";
import { canonicalPath } from "./paths.mts";

/**
 * A file in a worktree's git admin directory with each name that its dev
 * container, Compose project and ports have had, one per line. The names come
 * from the worktree's folder, which can be renamed and reused, but the admin
 * directory stays with its worktree. So this says whose they are.
 */
const NAMES_FILE = "weka-names";

/** The names that a worktree has used in Docker and for its ports. */
export interface Claim {
  /** The worktree's folder, which may be missing. */
  path: string;
  names: string[];
}

function readNames(dir: string, path: string): string[] {
  const file = join(dir, NAMES_FILE);
  if (existsSync(file)) {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((name) => name !== "");
  }
  // `weka up` ran before it kept this file.
  return existsSync(join(dir, GITFILE_COPY)) ? [basename(path)] : [];
}

/**
 * The claim of every worktree that git knows, even those with no names, and of
 * the primary clone once it has one. Throws when they can't be read.
 */
export function readClaims(primary: string): Claim[] {
  const common = git(primary, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (!common.ok) throw new Error(`git rev-parse failed: ${common.stderr}`);
  const commonDir = resolve(common.stdout);
  const names = readNames(commonDir, primary);
  const own = names.length > 0 ? [{ path: primary, names }] : [];
  const parent = join(commonDir, "worktrees");
  if (!existsSync(parent)) return own;
  const linked = readdirSync(parent).flatMap((id) => {
    const dir = join(parent, id);
    const gitdir = join(dir, "gitdir");
    if (!existsSync(gitdir)) return [];
    // Relative to the admin directory with git's worktree.useRelativePaths.
    const path = dirname(resolve(dir, readFileSync(gitdir, "utf8").trim()));
    return [{ path, names: readNames(dir, path) }];
  });
  return [...own, ...linked];
}

/** The claim of the worktree at `path`, or undefined when git doesn't know it. */
export function claimOf(
  claims: readonly Claim[],
  path: string,
): Claim | undefined {
  const wanted = canonicalPath(path);
  return claims.find((claim) => canonicalPath(claim.path) === wanted);
}

/** A worktree other than the one at `path` that has used `name`, or undefined. */
export function otherClaimant(
  claims: readonly Claim[],
  path: string,
  name: string,
): Claim | undefined {
  const own = claimOf(claims, path);
  const key = nameKey(name);
  return claims.find(
    (claim) =>
      claim !== own && claim.names.some((used) => nameKey(used) === key),
  );
}

/** Records in the worktree's git admin directory that it uses `name`. */
export function addClaim(gitDir: string, path: string, name: string): void {
  const names = readNames(gitDir, path);
  if (existsSync(join(gitDir, NAMES_FILE)) && names.includes(name)) return;
  writeFileSync(
    join(gitDir, NAMES_FILE),
    `${[...new Set([...names, name])].join("\n")}\n`,
  );
}
