import { existsSync } from "node:fs";
import { basename } from "node:path";

import { listWorktrees } from "./git.mts";
import { resolveName } from "./names.mts";
import { canonicalPath } from "./paths.mts";
import { containing } from "./repo.mts";

import type { Context, Parsed, RunResult } from "./commands.mts";

/** The hidden command that the shell functions get the folder for `weka cd` from. */
export const CD_COMMAND = "__cd";

/** What each shell needs to load the `weka` function, and the file it goes in. */
export const SHELL_SETUP: readonly (readonly [
  shell: string,
  file: string,
  line: string,
])[] = [
  ["bash", "~/.bashrc", 'eval "$(weka completion bash)"'],
  ["zsh", "~/.zshrc", 'eval "$(weka completion zsh)"'],
  ["fish", "~/.config/fish/config.fish", "weka completion fish | source"],
  [
    "PowerShell",
    "$PROFILE",
    "weka completion powershell | Out-String | Invoke-Expression",
  ],
];

/**
 * Prints the folder of the named worktree. Without a name, that is the current
 * worktree for `path` and the primary clone for `cd`. It only asks git, so that
 * a broken weka.json doesn't keep anyone out of a folder.
 */
function printFolder(
  command: "cd" | "path",
  input: string | undefined,
  context: Context,
): RunResult {
  const fail = (reason: string): RunResult => ({
    exitCode: 1,
    stdout: "",
    stderr: `weka ${command}: ${reason}\n`,
  });
  const [primary, ...linked] = listWorktrees(context.cwd).map((info) => {
    const slug = basename(info.path);
    return { name: info.branch ?? slug, slug, path: info.path };
  });
  if (primary === undefined) return fail("not inside a git repository");

  // The primary clone comes last, so that a worktree wins from its folder name.
  const entries = [...linked, primary];
  let match;
  if (input !== undefined) match = resolveName(input, entries);
  else if (command === "cd") match = primary;
  else {
    // git can list a worktree by a path that is now a symlink to it.
    const real = entries.map((entry) => ({
      entry,
      path: canonicalPath(entry.path),
    }));
    match = containing(canonicalPath(context.cwd), real)?.entry;
  }
  const path = entries.find((entry) => entry === match)?.path;
  if (path === undefined) {
    return fail(
      input === undefined
        ? "not inside a worktree"
        : `no worktree named ${input}`,
    );
  }
  if (!existsSync(path)) return fail(`${path} doesn't exist`);
  return { exitCode: 0, stdout: `${path}\n`, stderr: "" };
}

/** `weka path`: prints a worktree's folder and nothing else. */
export function pathCommand(parsed: Parsed, context: Context): RunResult {
  return printFolder("path", parsed.positionals[0], context);
}

/**
 * `weka cd`. A program can't change its shell's folder, so the shell functions
 * run `__cd` to get the folder. Anyone else is told how to load the function.
 */
export function cdCommand(parsed: Parsed, context: Context): RunResult {
  if (context.shellFunction === true) {
    return printFolder("cd", parsed.positionals[0], context);
  }
  const steps = SHELL_SETUP.map(
    ([shell, file, line]) => `  ${shell}, in ${file}:\n    ${line}\n`,
  );
  return {
    exitCode: 1,
    stdout: "",
    stderr: `weka cd: this needs weka's shell function. Run 'weka setup' to add it to your shell, or to update it. Or add this line yourself, then open a new shell:\n\n${steps.join("")}\nWithout the function, 'weka path' prints the folder.\n`,
  };
}
