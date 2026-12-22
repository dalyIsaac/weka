import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { Context } from "./commands.mts";
import { confirmFromStdin } from "./confirm.mts";
import { exec } from "./exec.mts";
import { stateDir } from "./ports.mts";

const SCRIPT = "weka.ps1";

/** Ends the line that weka adds to a profile, and is how weka finds it again. */
const MARKER = "# Added by weka setup";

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
 * The line for a profile, which loads the script at `script`. It does nothing
 * where the script is missing: profiles are often synced between machines, and
 * for the same reason it names the local app data folder by its variable.
 */
export function profileLine(
  script: string,
  localAppData: string | undefined = process.env["LOCALAPPDATA"],
): string {
  const path =
    localAppData !== undefined && script === join(localAppData, "weka", SCRIPT)
      ? `"$env:LOCALAPPDATA\\weka\\${SCRIPT}"`
      : `'${script.replaceAll(/['\u2018-\u201b]/g, "$&$&")}'`;
  return `if (Test-Path -LiteralPath ${path}) { . ${path} } ${MARKER}`;
}

const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);

/** A profile's encoding. Windows PowerShell's own tools write UTF-16. */
function encodingOf(content: Buffer): "utf16le" | "utf8" {
  return content.subarray(0, 2).equals(UTF16LE_BOM) ? "utf16le" : "utf8";
}

function hasLine(profile: string): boolean {
  if (!existsSync(profile)) return false;
  const content = readFileSync(profile);
  return content.toString(encodingOf(content)).includes(MARKER);
}

/** Adds `line` at the end of a profile, and leaves the rest of it as it is. */
function addLine(profile: string, line: string): void {
  mkdirSync(dirname(profile), { recursive: true });
  const content = existsSync(profile) ? readFileSync(profile) : Buffer.alloc(0);
  const encoding = encodingOf(content);
  const text = content.toString(encoding);
  const separator = text === "" || text.endsWith("\n") ? "" : "\r\n";
  appendFileSync(profile, Buffer.from(`${separator}${line}\r\n`, encoding));
}

/**
 * Offers to make an unquoted `--` work in PowerShell, by loading
 * powershell/weka.ps1 from the user's profiles. Asks before it changes a
 * profile, so it does nothing without a terminal. When the line is already
 * there, it only updates the script.
 */
export function setUpPowerShell(context: Context): {
  stdout: string;
  stderr: string;
} {
  const nothing = { stdout: "", stderr: "" };
  const canAsk = process.platform === "win32" && process.stdin.isTTY;
  if (context.powerShellProfiles === undefined && !canAsk) return nothing;
  try {
    const profiles = (context.powerShellProfiles ?? findProfiles)();
    const missing = profiles.filter((profile) => !hasLine(profile));
    const ask = context.confirm ?? confirmFromStdin;
    const question = `PowerShell drops the -- of 'weka exec -- <command>', unless it is quoted.\n${missing.map((profile) => `  ${profile}\n`).join("")}Add a line to your PowerShell profile, listed above, to fix that?`;
    const add = missing.length > 0 && ask(question) ? missing : [];
    if (add.length === 0 && missing.length === profiles.length) return nothing;

    const script = join(stateDir(), SCRIPT);
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(
      script,
      readFileSync(new URL(`../powershell/${SCRIPT}`, import.meta.url)),
    );
    for (const profile of add) addLine(profile, profileLine(script));
    if (add.length === 0) return nothing;
    return {
      stdout: `${add.map((profile) => `Added a line to ${profile}.\n`).join("")}Open a new PowerShell window to use it.\n`,
      stderr: "",
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      stdout: "",
      stderr: `warning: couldn't set up PowerShell: ${reason}\n`,
    };
  }
}
