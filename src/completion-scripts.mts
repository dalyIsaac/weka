import { readFileSync } from "node:fs";

import type { Parsed, RunResult } from "./commands.mts";

/** The script for each shell, in the package's completions folder. */
const SCRIPTS: Readonly<Record<string, string>> = {
  bash: "weka.bash",
  zsh: "weka.zsh",
  fish: "weka.fish",
  powershell: "weka.ps1",
};

export const SHELLS: readonly string[] = Object.keys(SCRIPTS);

/** `weka completion <shell>`: prints the script that adds tab completion to a shell. */
export function completionCommand(parsed: Parsed): RunResult {
  const shell = parsed.positionals[0];
  const file =
    shell !== undefined && Object.hasOwn(SCRIPTS, shell)
      ? SCRIPTS[shell]
      : undefined;
  if (file !== undefined) {
    const url = new URL(`../completions/${file}`, import.meta.url);
    return { exitCode: 0, stdout: readFileSync(url, "utf8"), stderr: "" };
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
