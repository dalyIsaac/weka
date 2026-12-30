import assert from "node:assert/strict";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";

import { exec } from "../../src/exec.mts";
import { REPO_ROOT } from "../e2e/helpers.mts";
import { isolatedGitEnv } from "./git-env.mts";
import { createRepoTemplate } from "./repo-template.mts";

function git(cwd: string, ...args: string[]): void {
  const result = exec("git", args, { cwd, env: isolatedGitEnv() });
  assert.ok(result.ok, `git ${args.join(" ")}: ${result.stderr}`);
}

/** Copies this checkout's tracked files, as they are now, into `dest`. */
function copyCheckout(dest: string): void {
  const list = exec("git", ["ls-files", "-z"], { cwd: REPO_ROOT });
  assert.ok(list.ok, list.stderr);
  for (const file of list.stdout.split("\0").filter(Boolean)) {
    // A file that is deleted but not staged is still listed.
    const source = join(REPO_ROOT, file);
    if (existsSync(source)) cpSync(source, join(dest, file));
  }
}

/** Makes a repository of this checkout in `dir`, with a worktree called `slug`. */
export function worktreeOfCheckout(
  dir: string,
  slug: string,
): { primary: string; worktree: string } {
  const template = createRepoTemplate();
  const primary = template.cloneTemplate(dir).clone;
  template.dispose();
  copyCheckout(primary);
  git(primary, "add", "-A");
  git(primary, "commit", "-q", "-m", "Copy of weka");
  const worktree = join(`${primary}.worktrees`, slug);
  git(primary, "worktree", "add", "-q", "-b", slug, worktree);
  return { primary, worktree };
}
