import { existsSync } from "node:fs";
import { basename } from "node:path";

import { listWorktrees } from "./git.mts";
import { resolveName } from "./names.mts";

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
 * Prints the folder of the named worktree, or of the primary clone. It only
 * asks git, so that a broken weka.json doesn't keep anyone out of a folder.
 */
function printFolder(
  command: string,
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
  const match = input === undefined ? primary : resolveName(input, entries);
  const path = entries.find((entry) => entry === match)?.path;
  if (path === undefined) return fail(`no worktree named ${input}`);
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
    stderr: `weka cd: this needs weka's shell function. Load it in your shell's startup file, then open a new shell:\n\n${steps.join("")}\nIf 'weka setup' added a block to your PowerShell profile, run it again to update the function.\nWithout the function, 'weka path' prints the folder.\n`,
  };
}
