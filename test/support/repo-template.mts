import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isolatedGitEnv } from "./git-env.mts";

export interface RepoTemplate {
  /**
   * Makes a fresh, independent copy of the template in `dest`: a bare `origin.git`
   * and a `clone` whose `origin` remote points at that copy. Each call is separate,
   * so tests can change their copy freely.
   */
  cloneTemplate(dest: string): { origin: string; clone: string };
  /** Removes the template. Call it from an `after` hook. */
  dispose(): void;
}

export interface RepoTemplateOptions {
  /** A folder to copy as the initial tree. Omit it for a single empty-ish README commit. */
  fixture?: string;
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", args, {
    cwd,
    env: isolatedGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Builds, once per test file, a bare `origin` with `main` pushed from a clone
 * that has one initial commit. Tests then copy it instead of running git init,
 * commit and push again.
 *
 * Call it from a `before` hook and call `dispose` from an `after` hook.
 */
export function createRepoTemplate(
  options: RepoTemplateOptions = {},
): RepoTemplate {
  const root = mkdtempSync(join(tmpdir(), "weka-template-"));
  const templateOrigin = join(root, "origin.git");
  const templateClone = join(root, "clone");

  git(root, ["init", "--bare", "-q", templateOrigin]);
  git(templateOrigin, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  if (options.fixture === undefined) {
    mkdirSync(templateClone);
    writeFileSync(join(templateClone, "README.md"), "README.md\n");
  } else {
    cpSync(options.fixture, templateClone, { recursive: true });
  }
  // As `weka init` asks, or every worktree with a container would look dirty.
  writeFileSync(
    join(templateClone, ".gitignore"),
    ".weka/\n.devcontainer/devcontainer.json\n.devcontainer/weka.compose.override.yml\n",
  );
  git(templateClone, ["init", "-q"]);
  git(templateClone, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(templateClone, ["add", "-A"]);
  git(templateClone, ["commit", "-q", "-m", "Initial commit"]);
  git(templateClone, ["remote", "add", "origin", templateOrigin]);
  git(templateClone, ["push", "-q", "-u", "origin", "main"]);
  // A real `git clone` sets origin/HEAD, which weka reads to find the default branch.
  git(templateClone, ["remote", "set-head", "origin", "main"]);

  return {
    cloneTemplate(dest: string) {
      const origin = join(dest, "origin.git");
      const clone = join(dest, "clone");
      cpSync(templateOrigin, origin, { recursive: true });
      cpSync(templateClone, clone, { recursive: true });
      // The copied clone still names the template origin, so point it at the copy.
      git(clone, ["remote", "set-url", "origin", origin]);
      return { origin, clone };
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
