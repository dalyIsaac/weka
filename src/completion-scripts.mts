import { readFileSync } from "node:fs";

import type { Parsed, RunResult } from "./commands.mts";

/** The scripts for each shell. PowerShell's function is in a file of its own. */
const SCRIPTS = {
  bash: ["completions/weka.bash"],
  zsh: ["completions/weka.zsh"],
  fish: ["completions/weka.fish"],
  powershell: ["completions/weka.ps1", "powershell/weka.ps1"],
} as const;

type Shell = keyof typeof SCRIPTS;

export const SHELLS: readonly string[] = Object.keys(SCRIPTS);

function isShell(name: string): name is Shell {
  return Object.hasOwn(SCRIPTS, name);
}

/** The script that adds tab completion and `weka cd` to a shell. */
export function completionScript(shell: Shell): Buffer {
  const parts = SCRIPTS[shell].map((file) =>
    readFileSync(new URL(`../${file}`, import.meta.url), "utf8"),
  );
  return Buffer.from(parts.join("\n"));
}

/** `weka completion <shell>`: prints the script that adds tab completion and `weka cd` to a shell. */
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
