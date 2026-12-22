import { readFileSync } from "node:fs";

import type { Parsed, RunResult } from "./commands.mts";

/** The scripts for each shell. PowerShell's function is apart, because `weka setup` installs it too. */
const SCRIPTS: Readonly<Record<string, readonly string[]>> = {
  bash: ["completions/weka.bash"],
  zsh: ["completions/weka.zsh"],
  fish: ["completions/weka.fish"],
  powershell: ["completions/weka.ps1", "powershell/weka.ps1"],
};

export const SHELLS: readonly string[] = Object.keys(SCRIPTS);

/** `weka completion <shell>`: prints the script that adds tab completion and `weka cd` to a shell. */
export function completionCommand(parsed: Parsed): RunResult {
  const shell = parsed.positionals[0];
  const files =
    shell !== undefined && Object.hasOwn(SCRIPTS, shell)
      ? SCRIPTS[shell]
      : undefined;
  if (files !== undefined) {
    const stdout = files
      .map((file) =>
        readFileSync(new URL(`../${file}`, import.meta.url), "utf8"),
      )
      .join("\n");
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
