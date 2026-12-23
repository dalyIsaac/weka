import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Context } from "./commands.mts";
import { completionScript } from "./completion-scripts.mts";
import { exec } from "./exec.mts";
import { managedBlock, setUpProfiles, type SetupOutput } from "./profile.mts";

const SCRIPT = "weka.ps1";

/** Windows PowerShell and PowerShell 7 have separate profiles. */
const PROGRAMS = ["powershell", "pwsh"];

const PRINT_PROFILE =
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $PROFILE.CurrentUserAllHosts";

/** The profile of each PowerShell on this machine, which may not exist yet. */
function findProfiles(): string[] {
  const paths = PROGRAMS.map((program) =>
    exec(
      program,
      ["-NoProfile", "-NonInteractive", "-Command", PRINT_PROFILE],
      {
        timeoutMs: 20_000,
      },
    ),
  )
    .filter((result) => result.ok && result.stdout !== "")
    .map((result) => result.stdout);
  return [...new Set(paths)];
}

/**
 * The line that loads the script at `script`. It does nothing where the script
 * is missing: profiles are often synced between machines, and for the same
 * reason it names the local app data folder by its variable.
 */
function loadLine(script: string, localAppData: string | undefined): string {
  const path =
    localAppData !== undefined && script === join(localAppData, "weka", SCRIPT)
      ? `"$env:LOCALAPPDATA\\weka\\${SCRIPT}"`
      : `'${script.replaceAll(/['\u2018-\u201b]/g, "$&$&")}'`;
  return `if (Test-Path -LiteralPath ${path}) { . ${path} }`;
}

/** The block for a profile, which loads the script at `script`. */
export function profileBlock(
  script: string,
  localAppData: string | undefined = process.env["LOCALAPPDATA"],
): string {
  return managedBlock([loadLine(script, localAppData)], "\r\n");
}

/** The function that keeps an unquoted `--`, then tab completion. */
export function powerShellScript(): Buffer {
  return Buffer.concat([
    readFileSync(new URL(`../powershell/${SCRIPT}`, import.meta.url)),
    Buffer.from("\n"),
    completionScript("powershell"),
  ]);
}

/**
 * Offers to add tab completion to PowerShell, and to make an unquoted `--` work
 * in it. Does nothing when nobody can answer.
 */
export async function setUpPowerShell(context: Context): Promise<SetupOutput> {
  const canAsk = process.platform === "win32" && context.interactive === true;
  if (context.powerShellProfiles === undefined && !canAsk) {
    return { stdout: "", stderr: "" };
  }
  try {
    return await setUpProfiles(context, {
      profiles: (context.powerShellProfiles ?? findProfiles)(),
      script: SCRIPT,
      content: powerShellScript(),
      load: (path) => [loadLine(path, process.env["LOCALAPPDATA"])],
      newline: "\r\n",
      about:
        "weka can add tab completion to PowerShell, and make 'weka exec -- <command>' work without quotes around the --. It adds a block to your profile:\n",
      question: "Set up PowerShell?",
      next: "Open a new PowerShell window to use it.",
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      stdout: "",
      stderr: `warning: couldn't set up PowerShell: ${reason}\n`,
    };
  }
}
