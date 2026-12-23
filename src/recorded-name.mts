import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { git } from "./git.mts";
import type { Entry } from "./worktrees.mts";

/**
 * A file in a worktree's git admin directory with the name that weka first knew
 * the worktree by, exactly, and then a line break. It is the name
 * from `weka new --name`, or else the first branch that weka saw in it. The
 * colour and the title come from it, so they stay the same when another branch is checked out.
 */
const TITLE_FILE = "weka-title";

function read(file: string): string | undefined {
  try {
    // Only the last line break: a folder name can have others.
    return readFileSync(file, "utf8").replace(/\n$/, "") || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The name recorded for the worktree. Without one, records its current branch.
 * A detached worktree's folder name isn't recorded, because it can be detached
 * for a moment only, such as in a rebase.
 * Never throws: when that can't be saved, the current name is good enough for
 * a colour and a title.
 */
export function recordedName(
  entry: Pick<Entry, "name" | "path" | "branch">,
): string {
  const gitDir = git(entry.path, ["rev-parse", "--absolute-git-dir"]);
  if (!gitDir.ok) return entry.name;
  const file = join(gitDir.stdout, TITLE_FILE);
  const recorded = read(file);
  if (recorded !== undefined) return recorded;
  if (entry.branch === undefined) return entry.name;
  try {
    writeFileSync(file, `${entry.name}\n`);
  } catch {
    // See above.
  }
  return entry.name;
}
