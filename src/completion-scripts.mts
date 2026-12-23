import { readFileSync } from "node:fs";

import type { Parsed, RunResult } from "./commands.mts";

/** The script for each shell, in the package's completions folder. */
const SCRIPTS = {
  bash: "weka.bash",
  zsh: "weka.zsh",
  fish: "weka.fish",
  powershell: "weka.ps1",
} as const;

type Shell = keyof typeof SCRIPTS;

export const SHELLS: readonly string[] = Object.keys(SCRIPTS);

function isShell(name: string): name is Shell {
  return Object.hasOwn(SCRIPTS, name);
}

/** The script that adds tab completion to a shell. */
export function completionScript(shell: Shell): Buffer {
  return readFileSync(
    new URL(`../completions/${SCRIPTS[shell]}`, import.meta.url),
  );
}

/** `weka completion <shell>`: prints the script that adds tab completion to a shell. */
export function completionCommand(parsed: Parsed): RunResult {
  const shell = parsed.positionals[0];
  if (shell !== undefined && isShell(shell)) {
    const stdout = completionScript(shell).toString("utf8");
    return { exitCode: 0, stdout, stderr: "" };
  }
  const problem =
    shell === undefined
      ? "weka completion needs a shell"
      : `weka completion: unknown shell '${shell}'`;
  return {
    exitCode: 1,
    stdout: "",
    stderr: `${problem}. Pass one of: ${SHELLS.join(", ")}\n`,
  };
}
