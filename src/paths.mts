import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { shortHash } from "./names.mts";

/**
 * One identity for a file or folder however it is reached: absolute, with
 * symlinks resolved when it exists, and case-folded on Windows and macOS.
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const real = existsSync(absolute) ? realpathSync.native(absolute) : absolute;
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  return caseInsensitive ? real.toLowerCase() : real;
}

/**
 * The temporary folder of the dev container CLI for a worktree, which must
 * still exist unless `worktree` is what process.cwd() gives in it. That has no
 * symlinks, except on Windows, which keeps the path as it was given.
 */
export function cliTempFolder(worktree: string): string {
  const cwd =
    process.platform !== "win32" && existsSync(worktree)
      ? realpathSync.native(worktree)
      : resolve(worktree);
  // With the user, because another one can't write to this one's folder.
  const user = process.getuid?.() ?? "";
  return join(tmpdir(), `weka-devcontainer-${user}-${shortHash(cwd)}`);
}
