import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_FILE,
  findRepoRoot,
  loadConfig,
  configProblem,
} from "./config.mts";
import { canonicalPath } from "./paths.mts";
import { setUpShell } from "./shell-setup.mts";
import { checkPrerequisites, prerequisiteError } from "./prerequisites.mts";
import { installSchema } from "./schema.mts";

import type { Context, Parsed, RunResult } from "./commands.mts";

function failure(stderr: string): RunResult {
  return { exitCode: 1, stdout: "", stderr };
}

/** The folder name `git clone` would use for a URL or path, or undefined when there is none. */
function repoNameFromUrl(url: string): string | undefined {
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
  const localKey = (path: string): string =>
    `local\n${canonicalPath(resolve(cwd, path.trim()))}`;
  const key = (location: string): string => {
    const local = fileUrlPath(location.trim());
    if (local !== undefined) return localKey(local);
    return isRemote(location)
      ? `remote\n${normalizeRemote(location)}`
      : localKey(location);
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

/** The primary clone that `weka setup` sets up. */
interface Located {
  root: string;
  action: "cloned" | "adopted";
  /** The worktree the command ran in, when it adopted that worktree's primary clone. */
  viaWorktree?: string;
}

/** The primary clone of the repository that holds `cwd`, or why there is none. */
function adoptCurrent(cwd: string): Located | string {
  const found = findRepoRoot(cwd);
  if (found === undefined) {
    return "not inside a git repository; pass a URL to clone: weka setup <url> [<dir>]";
  }
  if (!isLinkedWorktree(found)) return { root: found, action: "adopted" };
  const root = primaryCloneRoot(found);
  return root === undefined
    ? `${found} is a worktree, and its primary clone can't be found`
    : { root, action: "adopted", viaWorktree: found };
}

/** The clone that is already at `target`, or why it isn't the primary clone of `url`. */
function adoptExisting(
  target: string,
  url: string,
  cwd: string,
): Located | string {
  if (isLinkedWorktree(target)) {
    return `${target} is a worktree, not a primary clone`;
  }
  const origin = originUrl(target);
  if (
    origin === undefined ||
    !sameRepository(originLocation(origin, target), url, cwd)
  ) {
    return `${target} is a clone of ${origin || "no remote"}, not ${url}. Run 'weka setup' inside it to adopt it, or choose another folder.`;
  }
  return { root: target, action: "adopted" };
}

/** Clones `url` into `dir`, or adopts the clone that is there. Returns what went wrong, if anything. */
function cloneOrAdopt(
  url: string,
  dir: string | undefined,
  cwd: string,
): Located | string {
  const folder = dir ?? repoNameFromUrl(url);
  if (folder === undefined) {
    return `can't work out a folder name from '${url}'; pass one: weka setup <url> <dir>`;
  }
  const target = resolve(cwd, folder);
  if (existsSync(join(target, ".git"))) return adoptExisting(target, url, cwd);
  if (
    existsSync(target) &&
    (!statSync(target).isDirectory() || !isEmptyDir(target))
  ) {
    return `${target} already exists and isn't a git clone`;
  }
  // git would "clone" a missing local path onto itself and succeed with an empty repository.
  if (resolve(cwd, url) === target) return `${url} doesn't exist`;
  mkdirSync(dirname(target), { recursive: true });
  const error = clone(url, target);
  return error === undefined
    ? { root: target, action: "cloned" }
    : `couldn't clone ${url}:\n${error}`;
}

/** What `weka setup` did. `created` is the worktrees folder, when it is new. */
function describeSetup(
  { root, action, viaWorktree }: Located,
  created: string | undefined,
): string {
  const lines: string[] = [];
  if (viaWorktree !== undefined) {
    lines.push(
      `${viaWorktree} is a worktree, so weka used its primary clone ${root}.`,
    );
  }
  if (action === "cloned") lines.push(`Cloned into ${root}.`);
  else if (created !== undefined) lines.push(`Adopted ${root}.`);
  if (created !== undefined) {
    lines.push(`Created the worktrees folder ${created}.`);
  }
  return lines.map((line) => `${line}\n`).join("");
}

/**
 * Sets up the primary clone: clones `<url>` (into `[<dir>]`, default the
 * repository name) or, with no arguments, adopts the clone containing the
 * current folder. Safe to run again.
 */
export async function setup(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const [url, dirArgument] = parsed.positionals;

  const problems = checkPrerequisites();
  if (problems.length > 0) return failure(prerequisiteError(problems));

  const located =
    url === undefined
      ? adoptCurrent(context.cwd)
      : cloneOrAdopt(url, dirArgument, context.cwd);
  if (typeof located === "string") return failure(`weka setup: ${located}\n`);
  const { root } = located;

  // Read the config after cloning, so its minimum version applies to what was cloned.
  const loaded = loadConfig(root, context.version);
  const problem = configProblem(loaded, context.version);
  if (problem !== undefined) return failure(problem);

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

  const missing =
    loaded.status === "none"
      ? `warning: ${root} has no ${CONFIG_FILE}; run 'weka init' in it.\n`
      : "";
  const shell = await setUpShell(context);
  const done = describeSetup(located, hadWorktrees ? undefined : worktrees);
  return {
    exitCode: 0,
    stdout: done + shell.stdout,
    stderr: missing + shell.stderr,
  };
}
