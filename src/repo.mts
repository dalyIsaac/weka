import { realpathSync } from "node:fs";
import { basename } from "node:path";

import { CONFIG_FILE, loadConfig } from "./config.mts";
import {
  branchExists,
  defaultBranch,
  listWorktrees,
  type WorktreeInfo,
} from "./git.mts";
import { primaryCloneRoot, worktreesPath } from "./setup.mts";
import { isInside } from "./worktrees.mts";

import type { Context } from "./commands.mts";

/** Where a weka-managed repository keeps its worktrees. */
export interface Repo {
  /** The primary clone's root. */
  primary: string;
  worktreesDir: string;
  /** The default branch: weka.json's defaultBranch, or the git-based default. */
  base: string;
  /** The folder the command runs in, resolved. */
  cwd: string;
}

function resolvedCwd(cwd: string): string {
  try {
    // Only the native call expands Windows short names (PROGRA~1), which git's paths don't use.
    return realpathSync.native(cwd);
  } catch {
    return cwd;
  }
}

/** Finds the repository for `context.cwd`, or a message explaining why it can't. */
export function locate(context: Context): Repo | string {
  const loaded = loadConfig(context.cwd, context.version);
  if (loaded.status === "none") {
    return `weka: no ${CONFIG_FILE} found for this folder. Run 'weka setup' or 'weka init' in the repository first.`;
  }
  if (loaded.status !== "ok") {
    return `weka: can't load ${CONFIG_FILE}`;
  }
  const primary = primaryCloneRoot(loaded.root);
  if (primary === undefined) {
    return "weka: this folder isn't inside a git repository";
  }
  const configured = loaded.config.defaultBranch;
  if (
    configured !== undefined &&
    branchExists(primary, configured) === "none"
  ) {
    return `weka: ${CONFIG_FILE} defaultBranch "${configured}" doesn't exist in this repository`;
  }
  return {
    primary,
    worktreesDir: worktreesPath(primary, loaded.config.worktreesFolder),
    base: defaultBranch(primary, configured),
    cwd: resolvedCwd(context.cwd),
  };
}

/** The item whose folder holds `cwd`, preferring the innermost one. */
export function containing<T extends { path: string }>(
  cwd: string,
  items: readonly T[],
): T | undefined {
  let best: T | undefined;
  for (const item of items) {
    if (!isInside(cwd, item.path)) continue;
    if (best === undefined || item.path.length > best.path.length) best = item;
  }
  return best;
}

/** The primary clone's entry, as git lists it first. */
export function primaryInfo(primary: string): WorktreeInfo | undefined {
  return listWorktrees(primary)[0];
}

/** The primary clone's entry, when `input` is its branch or folder name. */
export function primaryNamed(
  primary: string,
  input: string,
): WorktreeInfo | undefined {
  const info = primaryInfo(primary);
  if (info === undefined) return undefined;
  const named = info.branch === input || basename(info.path) === input;
  return named ? info : undefined;
}
