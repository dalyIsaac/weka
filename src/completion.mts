import { basename } from "node:path";

import { exec } from "./exec.mts";
import { listWorktrees } from "./git.mts";
import { resolveName } from "./names.mts";
import { labelOf } from "./worktrees.mts";

import type { Command } from "./commands.mts";

/** The parts of a command that completion reads. */
export type Completable = Pick<
  Command,
  "name" | "aliases" | "args" | "maxPositionals" | "flags" | "candidates"
> & {
  /** Options that take a value, as `--from <branch>` or `--from=<branch>`. `value` names the kind of value. */
  valueFlags?: Readonly<
    Record<string, { value: string; choices?: readonly string[] }>
  >;
  /** The fixed choices for each argument, instead of `candidates`. The last ones also count for any arguments after it. */
  argumentChoices?: readonly (readonly string[])[];
};

/** The hidden command that the shell scripts call. It isn't in COMMANDS, so help doesn't list it. */
export const COMPLETE_COMMAND = "__complete";

export const HELP_OPTIONS = ["-h", "--help"];
export const VERSION_OPTIONS = ["-v", "--version"];
/** What `weka` accepts without a command. */
const ROOT_OPTIONS = [...HELP_OPTIONS, ...VERSION_OPTIONS];

interface WorktreeName {
  name: string;
  slug: string;
  current: boolean;
  primary?: boolean;
}

/** The names a repository offers. Each is only looked up when it is needed. */
export interface Names {
  /**
   * The managed worktrees, by branch or else folder name, and the primary
   * clone. `current` is the one that holds the current folder.
   */
  worktrees(): WorktreeName[];
  /** The branches, local or on origin, that `weka new` can make a worktree for. */
  branches(): string[];
  /** Every branch, local or on origin. Those on origin are also there as `origin/<name>`. */
  startPoints(): string[];
}

/**
 * Whether a candidate can be offered. A name that starts with a dash would be
 * read as an option. A control character could break the line-based output or
 * send an escape code to the terminal. U+FFFD stands for bytes that are lost.
 */
function isUsable(name: string): boolean {
  return name !== "" && !/^-|[\p{Cc}\p{Zl}\p{Zp}\uFFFD]/u.test(name);
}

function worktreeNames(
  prefix: string,
  names: Names,
  options: { skipCurrent: boolean },
): string[] {
  const listed = names.worktrees();
  const linked = listed.filter((w) => !w.primary);
  // A worktree wins a name over the primary clone, and weka rm refuses that.
  const taken = new Set(linked.flatMap((w) => [w.name, w.slug]));
  // With its branch taken, the primary clone still goes by its folder name.
  const primary: WorktreeName[] = [];
  for (const w of listed) {
    if (!w.primary || options.skipCurrent) continue;
    const name = taken.has(w.name) ? w.slug : w.name;
    if (!taken.has(name))
      primary.push({ name, slug: w.slug, current: w.current });
  }
  const all = [...linked, ...primary];
  const offered = all.filter((w) => !(options.skipCurrent && w.current));
  // labelOf adds the folder names that don't come from the branch, as with
  // `weka new --name`. The primary clone's was never a worktree's name.
  const byName = offered
    .flatMap((w) =>
      primary.includes(w) ? [w.name] : [w.name, labelOf(w, all)],
    )
    .filter((name) => name.startsWith(prefix));
  if (byName.length > 0) return byName;
  // Those that weka made work too, but would only repeat the branches.
  return offered
    .filter((w) => w.slug.startsWith(prefix) && resolveName(w.slug, all) === w)
    .map((w) => w.slug);
}

function positionalCandidates(
  command: Completable,
  prefix: string,
  names: Names,
  /** How many arguments come before it. */
  index: number,
): readonly string[] {
  const { argumentChoices, candidates } = command;
  if (argumentChoices !== undefined) {
    return argumentChoices[Math.min(index, argumentChoices.length - 1)] ?? [];
  }
  // A list of choices, or a branch, is only for the first argument.
  if (index > 0) return [];
  if (Array.isArray(candidates)) return candidates;
  if (candidates === "branches") return names.branches().filter(isUsable);
  if (!command.args.includes("<branch or name>")) return [];
  return worktreeNames(prefix, names, {
    skipCurrent: candidates === "other-worktrees",
  }).filter(isUsable);
}

/** What the words before the one being typed mean. */
interface Given {
  positionals: number;
  options: string[];
  /** The option whose value comes next. */
  awaiting: string | undefined;
}

function readGiven(command: Completable, words: readonly string[]): Given {
  const valueFlags = command.valueFlags ?? {};
  const given: Given = { positionals: 0, options: [], awaiting: undefined };
  for (const word of words) {
    if (given.awaiting !== undefined) {
      given.awaiting = undefined;
    } else if (word === "-" || !word.startsWith("-")) {
      // As parseArguments counts them.
      given.positionals++;
    } else {
      const option = word.replace(/=.*$/s, "");
      given.options.push(option);
      if (option === word && Object.hasOwn(valueFlags, option)) {
        given.awaiting = option;
      }
    }
  }
  return given;
}

/** The values for an option: its choices, or branches. */
function valueCandidates(
  command: Completable,
  option: string,
  names: Names,
): string[] {
  const { value = "", choices } = command.valueFlags?.[option] ?? {};
  if (choices !== undefined) return [...choices];
  return value.includes("branch") ? names.startPoints().filter(isUsable) : [];
}

/** The command's options that aren't `given` yet. */
function optionCandidates(
  command: Completable,
  given: readonly string[],
): string[] {
  const own = Object.keys({ ...command.flags, ...command.valueFlags });
  const help = HELP_OPTIONS.some((o) => given.includes(o));
  return [
    ...own.filter((o) => !given.includes(o)),
    ...(help ? [] : HELP_OPTIONS),
  ];
}

/**
 * What can replace the last of `words`, the word being typed. `words` are those
 * after `weka`, up to the cursor.
 */
export function complete(
  words: readonly string[],
  commands: readonly Completable[],
  names: Names,
  rootOptions: readonly string[] = ROOT_OPTIONS,
): string[] {
  const prefix = words.at(-1) ?? "";
  const before = words.slice(0, -1);
  const matching = (candidates: readonly string[]): string[] =>
    [...new Set(candidates)].filter((c) => c.startsWith(prefix)).toSorted();

  const [name, ...rest] = before;
  if (name === undefined) {
    return matching(
      prefix.startsWith("-")
        ? rootOptions
        : commands.flatMap((c) => [c.name, ...c.aliases]),
    );
  }
  const command = commands.find(
    (c) => c.name === name || c.aliases.includes(name),
  );
  // After `--` comes a command of the user's own.
  if (command === undefined || rest.includes("--")) return [];

  const given = readGiven(command, rest);
  if (given.awaiting !== undefined) {
    return matching(valueCandidates(command, given.awaiting, names));
  }

  const [, option] = /^(--?[^=]+)=/.exec(prefix) ?? [];
  if (option !== undefined) {
    if (!Object.hasOwn(command.valueFlags ?? {}, option)) return [];
    const values = valueCandidates(command, option, names);
    return matching(values.map((value) => `${option}=${value}`));
  }
  if (prefix.startsWith("-")) {
    return matching(optionCandidates(command, given.options));
  }
  if (given.positionals >= command.maxPositionals) return [];
  return matching(
    positionalCandidates(command, prefix, names, given.positionals),
  );
}

function nameOf(info: { branch: string | undefined; path: string }): string {
  return info.branch ?? basename(info.path);
}

/** The names in the repository that holds `cwd`. Only reads, and finds none when git fails. */
function repositoryNames(cwd: string): Names {
  let listed: ReturnType<typeof listWorktrees> | undefined;
  const infos = (): ReturnType<typeof listWorktrees> =>
    (listed ??= listWorktrees(cwd));
  /** The full names of the branches, local and on origin. */
  const refs = (): string[] => {
    // exec, because a large repository has more branches than git() can return.
    const result = exec(
      "git",
      [
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads/",
        "refs/remotes/origin/",
      ],
      { cwd },
    );
    if (!result.ok || result.stdout === "") return [];
    return result.stdout
      .split(/\r?\n/)
      .filter((ref) => ref !== "refs/remotes/origin/HEAD");
  };
  return {
    worktrees() {
      const all = infos();
      if (all.length === 0) return [];
      const top = exec("git", ["rev-parse", "--show-toplevel"], { cwd }).stdout;
      return all.map((info, index) => ({
        name: nameOf(info),
        slug: basename(info.path),
        current: top !== "" && comparable(top) === comparable(info.path),
        primary: index === 0,
      }));
    },
    branches() {
      const used = new Set(infos().map(nameOf));
      return refs()
        .map((ref) => ref.replace(/^refs\/(heads|remotes\/origin)\//, ""))
        .filter((branch) => !used.has(branch));
    },
    startPoints() {
      return refs().flatMap((ref) => {
        const local = ref.replace(/^refs\/heads\//, "");
        if (local !== ref) return [local];
        const branch = ref.replace(/^refs\/remotes\/origin\//, "");
        return [branch, `origin/${branch}`];
      });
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
 * The words that a shell script passes to a hidden command, and how to encode
 * what the command prints.
 *
 * `--base64 <text>` passes the words as a base64 JSON list instead, and gets the
 * output in base64 too. PowerShell needs it: Windows PowerShell drops empty
 * arguments and decodes output with a legacy code page, and weka.cmd would run
 * what follows a `&` in a word.
 */
export function wordsFromShell(args: readonly string[]): {
  words: readonly string[];
  encode: (text: string) => string;
} {
  const decoded =
    args[0] === "--base64" && args.length === 2
      ? decodeWords(args[1] ?? "")
      : undefined;
  if (decoded === undefined) return { words: args, encode: (text) => text };
  return {
    words: decoded,
    encode: (text) => `${Buffer.from(text, "utf8").toString("base64")}\n`,
  };
}

/**
 * What `weka __complete <args>` prints: one candidate per line. Never throws:
 * an error in the middle of the user's typing would only get in the way.
 */
export function completeOutput(
  args: readonly string[],
  commands: readonly Completable[],
  cwd?: string,
  rootOptions?: readonly string[],
): string {
  const { words, encode } = wordsFromShell(args);
  let text = "";
  try {
    const names = repositoryNames(cwd ?? process.cwd());
    text = complete(words, commands, names, rootOptions)
      .map((candidate) => `${candidate}\n`)
      .join("");
  } catch {
    // No candidates.
  }
  return encode(text);
}
