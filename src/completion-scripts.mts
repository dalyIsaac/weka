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

export function isShell(name: string): name is Shell {
  return Object.hasOwn(SCRIPTS, name);
}

function readScript(file: string): string {
  return readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
}

/** The lines around the parts of a script that only weka needs, for `weka cd` and for how to install it. */
const MARKER_LINE = /^ *# <\/?weka-only>\n/gm;
const WEKA_ONLY = /^ *# <weka-only>\n[^]*?^ *# <\/weka-only>\n/gm;

/** The script that adds tab completion and `weka cd` to a shell. */
export function completionScript(shell: Shell): Buffer {
  const parts = SCRIPTS[shell].map(readScript);
  return Buffer.from(parts.join("\n").replace(MARKER_LINE, ""));
}

/** How to install the script of a CLI made with weka/common: the file and the line to add to it. */
const INSTALL: Readonly<
  Record<Shell, { file: string; line: (program: string) => string }>
> = {
  bash: {
    file: "~/.bashrc",
    line: (program) => `eval "$(${program} completion bash)"`,
  },
  zsh: {
    file: "~/.zshrc, after compinit runs",
    line: (program) => `eval "$(${program} completion zsh)"`,
  },
  fish: {
    file: "~/.config/fish/config.fish",
    line: (program) => `${program} completion fish | source`,
  },
  powershell: {
    file: "your profile (the path in $PROFILE)",
    line: (program) =>
      `${program} completion powershell | Out-String | Invoke-Expression`,
  },
};

/**
 * The script that adds tab completion to a shell for `program`, a CLI made with
 * weka/common. `program` goes into the script as it is, so the caller checks it.
 */
export function customCompletionScript(shell: Shell, program: string): string {
  // Apart from the shells' own functions, such as _files in zsh.
  const prefix = `_weka_custom_${program.replace(/[^A-Za-z0-9]/g, "_")}`;
  const { file, line } = INSTALL[shell];
  const script = readScript(SCRIPTS[shell][0])
    .replace(WEKA_ONLY, "")
    .replace(/_weka|\bweka\b/g, (name) => (name === "weka" ? program : prefix));
  return `# Tab completion for ${program}. To install it, add this line to ${file}:
#
#   ${line(program)}

${script.replace(/^#compdef .*\n/, "").trimStart()}`;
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
