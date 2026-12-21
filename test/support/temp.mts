import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Runs `fn` in a fresh temporary directory, removing it afterwards. */
export function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "weka-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Creates an empty git repository in `dir`. */
export function gitInit(dir: string): void {
  execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
}

/** True when `dir` or one of its parents has a `.git` entry (a repository or worktree). */
export function insideGitRepo(dir: string): boolean {
  let current = resolve(dir);
  for (;;) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** Why a test that needs a non-repository temp folder can't run here, or undefined when it can. */
export function tempDirInsideRepoReason(): string | undefined {
  return insideGitRepo(tmpdir())
    ? `the OS temp folder (${tmpdir()}) is inside a git repository`
    : undefined;
}

/** Like withTempDir, for an async `fn`: the folder is removed once its promise settles. */
export async function withTempDirAsync<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "weka-test-"));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Cleanup failures must not replace the result or error of fn.
    }
  }
}
