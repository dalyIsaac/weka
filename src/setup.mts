import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_FILE,
  findRepoRoot,
  loadConfig,
  outdatedMessage,
} from "./config.mts";
import { checkPrerequisites, prerequisiteError } from "./prerequisites.mts";
import { installSchema } from "./schema.mts";

import type { Context, Parsed, RunResult } from "./commands.mts";

function failure(stderr: string): RunResult {
  return { exitCode: 1, stdout: "", stderr };
}

/** The folder name `git clone` would use for a URL or path, or undefined when there is none. */
export function repoNameFromUrl(url: string): string | undefined {
  const trimmed = url.trim().replace(/[/\\]+$/, "");
  const last = trimmed.split(/[/\\:]/).at(-1) ?? "";
  const name = last.replace(/\.git$/, "");
  return name === "" || name === "." || name === ".." ? undefined : name;
}

/** Where a repository's worktrees live: `worktreesFolder` from weka.json, else `<name>.worktrees` beside the clone. */
export function worktreesPath(
  root: string,
  worktreesFolder: string | undefined,
): string {
  return resolve(root, worktreesFolder ?? `../${basename(root)}.worktrees`);
}

/** True when `root` is a linked worktree rather than a primary clone (its `.git` is a file). */
function isLinkedWorktree(root: string): boolean {
  return statSync(join(root, ".git")).isFile();
}

/**
 * The primary clone for a repository root or one of its linked worktrees, or
 * undefined when it can't be found.
 */
export function primaryCloneRoot(root: string): string | undefined {
  const dotGit = join(root, ".git");
  if (!existsSync(dotGit)) return undefined;
  if (statSync(dotGit).isDirectory()) return root;
  const result = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) return undefined;
  const common = resolve(root, result.stdout.trim());
  return basename(common) === ".git" ? dirname(common) : undefined;
}

/** The local path a `file://` URL names, or undefined when `location` isn't one. */
function fileUrlPath(location: string): string | undefined {
  if (!/^file:\/\//i.test(location)) return undefined;
  try {
    return fileURLToPath(location);
  } catch {
    return undefined;
  }
}

/** True for a URL such as `https://host/o/r` or `git@host:o/r`, false for a local path. */
function isRemote(location: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location)) return true;
  if (/^[A-Za-z]:[\\/]/.test(location)) return false;
  return /^(?:[^\s/\\:@]+@)?[^\s/\\:]+:/.test(location);
}

/** A remote URL without cosmetic differences: no trailing slashes or `.git`, lowercase host. */
function normalizeRemote(url: string): string {
  const trimmed = url
    .trim()
    .replace(/[/\\]+$/, "")
    .replace(/\.git$/, "")
    .replace(/[/\\]+$/, "");
  const withScheme = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(.*)$/i.exec(trimmed);
  if (withScheme) {
    const [, scheme = "", authority = "", rest = ""] = withScheme;
    const at = authority.lastIndexOf("@");
    const userInfo = authority.slice(0, at + 1);
    const host = authority.slice(at + 1).toLowerCase();
    return `${scheme}${userInfo}${host}${rest}`;
  }
  const scp = /^((?:[^@/\\:]+@)?)([^/\\:]+)(:.*)$/.exec(trimmed);
  if (scp) {
    const [, userInfo = "", host = "", rest = ""] = scp;
    return `${userInfo}${host.toLowerCase()}${rest}`;
  }
  return trimmed;
}

/** A local path made absolute against `cwd` with symlinks resolved; case-folded on Windows and macOS. */
function normalizeLocal(path: string, cwd: string): string {
  const absolute = resolve(cwd, path.trim());
  const real = existsSync(absolute) ? realpathSync.native(absolute) : absolute;
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  return caseInsensitive ? real.toLowerCase() : real;
}

/**
 * The location of a clone's `origin`, as seen from the clone. A relative local
 * path (git allows `../x`) is relative to the clone's folder, not the cwd; a
 * `file://` URL is the local path it names; other remote URLs are returned unchanged.
 */
export function originLocation(origin: string, cloneRoot: string): string {
  const filePath = fileUrlPath(origin.trim());
  if (filePath !== undefined) return filePath;
  return isRemote(origin) ? origin : resolve(cloneRoot, origin.trim());
}

/**
 * True when two repository locations name the same repository. Trailing
 * slashes, a trailing `.git` and the case of a remote's host are ignored; local
 * paths, and `file://` URLs for them, are resolved against `cwd` and compared as
 * real paths. https and ssh forms of one repository are different locations.
 */
export function sameRepository(a: string, b: string, cwd: string): boolean {
  const key = (location: string): string => {
    const local = fileUrlPath(location.trim());
    if (local !== undefined) return `local\n${normalizeLocal(local, cwd)}`;
    return isRemote(location)
      ? `remote\n${normalizeRemote(location)}`
      : `local\n${normalizeLocal(location, cwd)}`;
  };
  return key(a) === key(b);
}

/** The URL of the `origin` remote of the clone at `dir`, or undefined when it has none. */
function originUrl(dir: string): string | undefined {
  const result = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) return undefined;
  return result.stdout.trim();
}

function isEmptyDir(path: string): boolean {
  return readdirSync(path).length === 0;
}

function clone(url: string, target: string): string | undefined {
  const result = spawnSync("git", ["clone", url, target], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status === 0) return undefined;
  const detail = `${result.stderr ?? ""}${result.error?.message ?? ""}`.trim();
  return detail === "" ? "git clone failed" : detail;
}

/**
 * Sets up the primary clone: clones `<url>` (into `[<dir>]`, default the
 * repository name) or, with no arguments, adopts the clone containing the
 * current folder. Safe to run again.
 */
export function setup(parsed: Parsed, context: Context): RunResult {
  const [url, dirArgument] = parsed.positionals;

  const problems = checkPrerequisites();
  if (problems.length > 0) return failure(prerequisiteError(problems));

  let root: string;
  let action: "cloned" | "adopted";
  /** The worktree the command ran in, when it adopted that worktree's primary clone. */
  let viaWorktree: string | undefined;
  if (url === undefined) {
    const found = findRepoRoot(context.cwd);
    if (found === undefined) {
      return failure(
        "weka setup: not inside a git repository; pass a URL to clone: weka setup <url> [<dir>]\n",
      );
    }
    if (isLinkedWorktree(found)) {
      const primary = primaryCloneRoot(found);
      if (primary === undefined) {
        return failure(
          `weka setup: ${found} is a worktree, and its primary clone can't be found\n`,
        );
      }
      viaWorktree = found;
      root = primary;
    } else {
      root = found;
    }
    action = "adopted";
  } else {
    const name = repoNameFromUrl(url);
    if (name === undefined && dirArgument === undefined) {
      return failure(
        `weka setup: can't work out a folder name from '${url}'; pass one: weka setup <url> <dir>\n`,
      );
    }
    const target = resolve(context.cwd, dirArgument ?? name ?? "");
    if (existsSync(join(target, ".git"))) {
      if (isLinkedWorktree(target)) {
        return failure(
          `weka setup: ${target} is a worktree, not a primary clone\n`,
        );
      }
      const origin = originUrl(target);
      if (
        origin === undefined ||
        !sameRepository(originLocation(origin, target), url, context.cwd)
      ) {
        return failure(
          `weka setup: ${target} is a clone of ${origin || "no remote"}, not ${url}. Run 'weka setup' inside it to adopt it, or choose another folder.\n`,
        );
      }
      root = target;
      action = "adopted";
    } else if (
      existsSync(target) &&
      (!statSync(target).isDirectory() || !isEmptyDir(target))
    ) {
      return failure(
        `weka setup: ${target} already exists and isn't a git clone\n`,
      );
    } else if (resolve(context.cwd, url) === target) {
      // git would "clone" a missing local path onto itself and succeed with an empty repository.
      return failure(`weka setup: ${url} doesn't exist\n`);
    } else {
      mkdirSync(dirname(target), { recursive: true });
      const error = clone(url, target);
      if (error !== undefined) {
        return failure(`weka setup: couldn't clone ${url}:\n${error}\n`);
      }
      root = target;
      action = "cloned";
    }
  }

  // Read the config after cloning, so its minimum version applies to what was cloned.
  const loaded = loadConfig(root, context.version);
  if (loaded.status === "outdated") {
    return failure(
      outdatedMessage(context.version, loaded.file, loaded.minimumVersion),
    );
  }
  if (loaded.status === "invalid") {
    return failure(
      `weka: ${loaded.file} is invalid:\n${loaded.errors.map((e) => `  ${e}`).join("\n")}\n`,
    );
  }

  const worktrees = worktreesPath(
    root,
    loaded.status === "ok" ? loaded.config.worktreesFolder : undefined,
  );
  const hadWorktrees = existsSync(worktrees);
  try {
    mkdirSync(worktrees, { recursive: true });
    if (loaded.status === "ok") installSchema(loaded.root);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failure(`weka setup: ${reason}\n`);
  }

  let stdout =
    action === "cloned"
      ? `Cloned into ${root}.\n`
      : hadWorktrees
        ? `${root} is already set up.\n`
        : `Adopted ${root}.\n`;
  if (!hadWorktrees) stdout += `Created the worktrees folder ${worktrees}.\n`;
  if (viaWorktree !== undefined) {
    stdout = `${viaWorktree} is a worktree, so weka used its primary clone ${root}.\n${stdout}`;
  }
  let stderr = "";
  if (loaded.status === "none") {
    stderr += `warning: ${root} has no ${CONFIG_FILE}; run 'weka init' in it.\n`;
  }
  return { exitCode: 0, stdout, stderr };
}
