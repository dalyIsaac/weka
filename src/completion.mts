import { basename } from "node:path";

import { exec } from "./exec.mts";
import { listWorktrees } from "./git.mts";
import { resolveName } from "./names.mts";

import type { Command } from "./commands.mts";

/** The hidden command that the shell scripts call. It isn't in COMMANDS, so help doesn't list it. */
export const COMPLETE_COMMAND = "__complete";

/** What `weka` accepts without a command. */
const ROOT_OPTIONS = ["-h", "--help", "-v", "--version"];
const HELP_OPTIONS = ["-h", "--help"];

/** The names a repository offers. Each is only looked up when it is needed. */
export interface Names {
  /** The managed worktrees, by branch or else folder name. `current` is the one that holds the current folder. */
  worktrees(): { name: string; slug: string; current: boolean }[];
  /** The branches, local or on origin, that `weka new` can make a worktree for. */
  branches(): string[];
}

/**
 * Whether a candidate can be offered. A name that starts with a dash would be
 * read as an option. A control character could break the line-based output or
 * send an escape code to the terminal.
 */
function isUsable(name: string): boolean {
  return name !== "" && !/^-|[\p{Cc}\p{Zl}\p{Zp}]/u.test(name);
}

function worktreeNames(
  prefix: string,
  names: Names,
  options: { skipCurrent: boolean },
): string[] {
  const all = names.worktrees();
  const offered = all.filter((w) => !(options.skipCurrent && w.current));
  const byName = offered
    .map((w) => w.name)
    .filter((name) => name.startsWith(prefix));
  if (byName.length > 0) return byName;
  // Folder names work too, but would only repeat the branches in a full list.
  return offered
    .filter((w) => w.slug.startsWith(prefix) && resolveName(w.slug, all) === w)
    .map((w) => w.slug);
}

function positionalCandidates(
  command: Command,
  prefix: string,
  names: Names,
): readonly string[] {
  const { candidates } = command;
  if (Array.isArray(candidates)) return candidates;
  if (candidates === "branches") return names.branches().filter(isUsable);
  if (!command.args.includes("<branch or name>")) return [];
  return worktreeNames(prefix, names, {
    skipCurrent: candidates === "other-worktrees",
  }).filter(isUsable);
}

/**
 * What can replace the last of `words`, the word being typed. `words` are those
 * after `weka`, up to the cursor.
 */
export function complete(
  words: readonly string[],
  commands: readonly Command[],
  names: Names,
): string[] {
  const prefix = words.at(-1) ?? "";
  const before = words.slice(0, -1);
  const matching = (candidates: readonly string[]): string[] =>
    [...new Set(candidates)].filter((c) => c.startsWith(prefix)).toSorted();

  const [name, ...given] = before;
  if (name === undefined) {
    return matching(
      prefix.startsWith("-")
        ? ROOT_OPTIONS
        : commands.flatMap((c) => [c.name, ...c.aliases]),
    );
  }
  const command = commands.find(
    (c) => c.name === name || c.aliases.includes(name),
  );
  // After `--` comes a command of the user's own.
  if (command === undefined || given.includes("--")) return [];

  if (prefix.startsWith("-")) {
    const help = HELP_OPTIONS.some((option) => given.includes(option));
    const own = Object.keys(command.flags).filter((f) => !given.includes(f));
    return matching([...own, ...(help ? [] : HELP_OPTIONS)]);
  }
  // As parseArguments counts them.
  const positionals = given.filter((w) => w === "-" || !w.startsWith("-"));
  if (positionals.length >= command.maxPositionals) return [];
  // A list of choices, or a branch, is only for the first argument.
  if (positionals.length > 0) return [];
  return matching(positionalCandidates(command, prefix, names));
}

function nameOf(info: { branch: string | undefined; path: string }): string {
  return info.branch ?? basename(info.path);
}

/** The names in the repository that holds `cwd`. Only reads, and finds none when git fails. */
export function repositoryNames(cwd: string): Names {
  let listed: ReturnType<typeof listWorktrees> | undefined;
  const infos = (): ReturnType<typeof listWorktrees> =>
    (listed ??= listWorktrees(cwd));
  return {
    worktrees() {
      const linked = infos().slice(1);
      if (linked.length === 0) return [];
      const top = exec("git", ["rev-parse", "--show-toplevel"], { cwd }).stdout;
      return linked.map((info) => ({
        name: nameOf(info),
        slug: basename(info.path),
        current: top !== "" && comparable(top) === comparable(info.path),
      }));
    },
    branches() {
      const used = new Set(infos().map(nameOf));
      // exec, because a large repository has more branches than git() can return.
      const refs = exec(
        "git",
        [
          "for-each-ref",
          "--format=%(refname)",
          "refs/heads/",
          "refs/remotes/origin/",
        ],
        { cwd },
      );
      if (!refs.ok) return [];
      return refs.stdout
        .split(/\r?\n/)
        .filter((ref) => ref !== "refs/remotes/origin/HEAD")
        .map((ref) => ref.replace(/^refs\/(heads|remotes\/origin)\//, ""))
        .filter((branch) => !used.has(branch));
    },
  };
}

/** A path as git prints it, in a form that can be compared. */
function comparable(path: string): string {
  const slashes = path.replaceAll("\\", "/");
  return process.platform === "win32" ? slashes.toLowerCase() : slashes;
}

/** The words in the argument that follows `--base64`, or undefined when it isn't a base64 JSON list of strings. */
function decodeWords(argument: string): string[] | undefined {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(argument, "base64").toString("utf8"),
    );
    return Array.isArray(value) && value.every((w) => typeof w === "string")
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What `weka __complete <args>` prints: one candidate per line. Never throws:
 * an error in the middle of the user's typing would only get in the way.
 *
 * `--base64 <text>` passes the words as a base64 JSON list instead, and gets the
 * output in base64 too. PowerShell needs it: Windows PowerShell drops empty
 * arguments and decodes output with a legacy code page, and weka.cmd would run
 * what follows a `&` in a word.
 */
export function completeOutput(
  args: readonly string[],
  commands: readonly Command[],
  cwd: string,
): string {
  const encoded =
    args[0] === "--base64" && args.length === 2
      ? decodeWords(args[1] ?? "")
      : undefined;
  let text = "";
  try {
    text = complete(encoded ?? args, commands, repositoryNames(cwd))
      .map((candidate) => `${candidate}\n`)
      .join("");
  } catch {
    // No candidates.
  }
  return encoded === undefined
    ? text
    : `${Buffer.from(text, "utf8").toString("base64")}\n`;
}
